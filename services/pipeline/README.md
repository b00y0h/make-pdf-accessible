# mpa-pipeline

The core of the remediation pipeline (`docs/REMEDIATION-PIPELINE-SPECS.md`, Specs 2 and 4). Every pipeline step imports it as `mpa_pipeline`.

| Module                         | What it holds                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mpa_pipeline.models`          | Frozen Pydantic v2 models: `JobStatus`, `Profile`, `PageText`, `TagOptions`, `TaggedPage`, `DocMeta`, `EngineCapabilities`, `QAElement`, `EvidenceManifest`        |
| `mpa_pipeline.engines`         | The `EngineAdapter` protocol, `EngineError`, the engine registry and `FakeEngine`                                                                                  |
| `mpa_pipeline.engines.inhouse` | Prototype in-house engine: pikepdf content marking, heuristic or Docling layout, optional Claude reading-order advisor (docs/INHOUSE-ENGINE.md); scored by `eval/` |
| `mpa_pipeline.recipe`          | The recipe fingerprint that keys the artifact cache (ADR-0001)                                                                                                     |
| `mpa_pipeline.storage`         | The `{tenant_id}/{kind}/...` S3 key layout (ADR-0008)                                                                                                              |
| `mpa_pipeline.validation`      | veraPDF runner, report parser and the `validator-verapdf` HTTP service (Spec 4)                                                                                    |
| `mpa_pipeline.evidence`        | Evidence pack v1: assemble, sign, store with Object Lock, verify offline (Spec 4, ADR-0004)                                                                        |
| `mpa_pipeline.signing`         | Manifest signers: `KmsSigner` (prod, and moto locally) and `LocalKeySigner`                                                                                        |
| `mpa_pipeline.tasks`           | The `pipeline` Container's HTTP server (`python -m mpa_pipeline.tasks.server`): split, tag-page, merge and evidence for the `remediate` Workflow (Spec 5)          |
| `mpa_pipeline.aws`             | boto3 sessions from IAM Roles Anywhere certificates (ADR-0013)                                                                                                     |

## The adapter contract

An engine tags one page at a time (`tag_page`), merges tagged pages into a document (`merge`), and declares what it supports (`capabilities`). Adapters are pure: bytes and models in, bytes and models out, with no S3, database or network access. `merge` sorts pages by number, rejects duplicates and accepts gaps, so a partial job can still merge the pages that succeeded. Failures raise `EngineError` with a machine-readable `error_code` (`INVALID_INPUT`, `ENCRYPTED_PDF`, `ENGINE_NOT_CONFIGURED`).

`FakeEngine` needs no licence. It produces a structurally valid tagged PDF (marked, with a structure tree, `/Lang`, title and `pdfuaid:part`), but it does not tag page content, so a PDF/UA validator still fails its output. It reports its own name and version, so the recipe never confuses its output with a real engine's.

A new engine joins the contract tests (`tests/test_engine_contract.py`) by registering in `mpa_pipeline/engines/registry.py`.

## Develop

Python 3.11 or later.

```bash
make test-pipeline        # installs the package into venv/ and runs pytest
make typecheck-pipeline   # mypy --strict
```

Or directly:

```bash
cd services/pipeline
pip install -e ".[dev]"
ruff check . && black --check . && mypy && pytest
```

`tests/fixtures/generate.py` writes the committed fixtures (`born-digital-40p.pdf`, `scanned-3p.pdf`); `tests/test_fixtures.py` checks that they still match it.

## OCR and alt text (Specs 5B and 6)

- `mpa_pipeline.tasks.ocr`: OCRmyPDF and Tesseract on one page with no text layer
  (`POST /ocr-page`). Needs the `ocr` extra and the `tesseract` binary; returns the page
  with a text layer and a `PageText` (paragraphs, mean word confidence) for the engine.
  Ghostscript is not used.
- `mpa_pipeline.describe`: alt text for a tagged page's `/Figure` elements
  (`POST /describe-page`). Figures are cropped with pypdfium2 (not PyMuPDF, which is AGPL).
  `ALT_TEXT_MODE=stub` (default) writes a placeholder at zero confidence;
  `ALT_TEXT_MODE=bedrock` asks Claude on Bedrock (`llm` extra, `BEDROCK_MODEL_ALT_TEXT`,
  prompt `describe/prompts/alt_text.v1.md`); `off` disables the route. Every machine
  description comes back with `needs_review`, and the Workflow files it as a review item.

## Validation and evidence (Spec 4)

Two HTTP services sit after merge in the `remediate` Workflow. Both are stateless: the Workflow reads R2 and posts to them.

**`validator-verapdf`** (`Dockerfile.validator-verapdf`: Java 21, veraPDF 1.30.4 from Maven Central, checksum-pinned). `POST /validate?profile=pdf_ua1_standard` with the PDF as the body returns a `ValidationResult` (`validation.v1`): `compliant`, rule and check counts, the failed rules, and veraPDF's raw JSON report under `report`. A non-compliant file is a normal `200`; `422 {error_code}` means veraPDF could not judge it (`INVALID_PDF`, `VALIDATOR_ERROR`, `PROFILE_NOT_SUPPORTED`). Profiles map to veraPDF flavours `ua1` (standard, forms) and `ua2` (math). `profile=html_first` takes the HTML page instead (`text/html`) and runs `validator-html/check.mjs` (Node, pinned by its `package-lock.json`): axe-core in jsdom over the WCAG 2.0 to 2.2 A and AA rules (colour contrast needs layout, so it is left to the template's manual audit) and the Nu HTML Checker (`vnu.jar`, on the same Java). Axe violations and Nu errors are the failed rules of the same `ValidationResult`; the evidence pack keeps it as `validator/html.json` with the raw `validator/axe.json` and `validator/html-validator.json`. Locally: `cd validator-html && npm ci`.

**Evidence** (`mpa_pipeline.evidence.service.handle_evidence`, mounted at `POST /evidence` by the pipeline Container; `Dockerfile.evidence` serves it alone for local use). It takes an `EvidenceRequest` (job, tenant, document hash, recipe, profile, engine, pages, the artifact files with their SHA-256, the validator's response, QA elements, timeline) and writes a pack under `{tenant}/evidence/{sha256}/{recipe}/{job_id}/`:

| File                     | What it is                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------- |
| `evidence.json`          | The record, schema `evidence.v1` (`src/mpa_pipeline/evidence/schema/evidence.v1.json`) |
| `timeline.jsonl`         | Stage events, one per line                                                             |
| `validator/verapdf.json` | The validator's full response, raw report included                                     |
| `qa/elements.jsonl`      | Per-element semantic QA scores (empty until Spec 6)                                    |
| `manifest.json`          | Every file above and every artifact (`artifacts/<path>`) with its SHA-256              |
| `manifest.sig`           | RSASSA-PKCS1-v1_5 SHA-256 signature of `manifest.json` (KMS, RSA-3072)                 |

Every object is written with an explicit Object Lock mode and retain-until date (`GOVERNANCE` in dev and staging, `COMPLIANCE` in prod, 1,095 days by default). `manifest.sig` is written last, so its presence marks a complete pack, and a retried step that finds one returns it instead of writing again. Configuration is by environment variable; see the docstring of `mpa_pipeline/evidence/service.py`.

Anyone can check a pack offline with the one-file verifier (Python and `cryptography`, nothing from this repo), or with OpenSSL:

```bash
python src/mpa_pipeline/evidence/verify.py PACK_DIR --public-key evidence-public-key.pem [--artifacts DIR]
openssl dgst -sha256 -verify evidence-public-key.pem -signature manifest.sig manifest.json
```

### Run it locally (no AWS)

[moto](https://github.com/getmoto/moto) stands in for S3 Object Lock and KMS, so the code path is the one prod uses, at no cost:

```bash
docker compose --profile pipeline up -d --build --wait moto validator-verapdf evidence
pip install "./services/pipeline[aws]"
python services/pipeline/scripts/evidence_e2e.py     # or: make evidence-e2e
```

The script tags a fixture with `FakeEngine`, validates it with real veraPDF (which fails it, as it should: `FakeEngine` does not tag content), writes the signed pack, downloads it from the bucket, verifies it offline and checks that deleting a locked version is refused. Ports: validator `8090`, evidence `8091` (`GET /public-key` serves the signing key), moto `5050`. moto keeps everything in memory, so restarting it empties the bucket and replaces the key.

Without Docker, the evidence service also runs with a local key and plain files: `EVIDENCE_STORE=filesystem EVIDENCE_DIR=./evidence EVIDENCE_SIGNER=local EVIDENCE_LOCAL_KEY_PATH=./evidence-key.pem python -m mpa_pipeline.evidence serve --port 8091`.

### In AWS

The platform stack (`infra/alchemy/src/platform/kms.ts`, `evidence.ts`) creates the signing key (`alias/pdf-accessibility-<env>-evidence-signing`) and the bucket (`pdf-accessibility-<env>-evidence-<account>`); the `pipeline` Roles Anywhere role may sign with the key and put locked objects, never bypass or shorten a lock. The Container sets `EVIDENCE_BUCKET`, `EVIDENCE_KMS_KEY_ID`, `EVIDENCE_OBJECT_LOCK_MODE` and the `AWS_ROLES_ANYWHERE_*` variables (`mpa_pipeline/aws.py`), and needs AWS's `aws_signing_helper` on its path.
