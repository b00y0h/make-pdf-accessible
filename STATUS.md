# Project Status

**Last updated:** 2026-12-06

This page says what the code does today. Earlier versions of it described features as complete that were mock outputs: a fixed accessibility score of 92, the original upload offered as the "accessible PDF", canned tag counts and invented alt text. Those were removed (Remediation Pipeline Spec 1), and this page was rewritten to match.

The plan for everything that is not built yet is in [`docs/REMEDIATION-PIPELINE-SPECS.md`](docs/REMEDIATION-PIPELINE-SPECS.md) (the pipeline), [`docs/ADR-COMPLETION-PLAN.md`](docs/ADR-COMPLETION-PLAN.md) (every architecture decision and how far it has got) and [`docs/adr/`](docs/adr/) (the decisions).

## In one paragraph

The platform runs locally with Docker Compose. A PDF uploaded through the web demo or the dashboard is processed by a Celery worker that extracts its text, tables and images and turns them into HTML, plain text, CSV, a rendered first-page preview and an extraction report. It does not produce an accessible (tagged) PDF, does not generate alt text, and does not validate anything against WCAG or PDF/UA, so no document has an accessibility score. Nothing is deployed for customers.

## What works

| Area                   | What it does                                                                                                                                                                                                                           | Where                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Local stack            | API, worker, Redis, PostgreSQL (migrated and seeded by `db-setup`) and LocalStack under Docker Compose                                                                                                                                 | `docker-compose.yml`, `Makefile`                    |
| Upload                 | Pre-signed uploads to LocalStack S3, a tenant-scoped document record in PostgreSQL and a Celery job                                                                                                                                    | `services/api/app/routes/documents.py`              |
| Extraction             | Text and tables with pdfplumber, image detection with PyMuPDF, pypdf as a fallback. A PDF that cannot be read fails the job instead of producing placeholder exports                                                                   | `services/worker/worker.py`                         |
| Exports                | HTML from heuristically inferred structure, plain text in reading order, CSV of extracted lines and metadata, a PNG of page 1, and an extraction report (page, text, table and image counts). None is checked against WCAG             | `services/worker/worker.py`, `services/worker/src/` |
| Downloads              | Pre-signed links for the artifacts a document actually has. The original PDF is always available; an accessible PDF is never offered unless the pipeline produced one                                                                  | `services/api/app/services/__init__.py`             |
| Web demo and dashboard | Upload, status, downloads, document list and detail. Scores and WCAG badges show only when a validator has recorded them, which today is never. The alt text review screen shows alt text from the API and is empty until some exists  | `web/`, `dashboard/`                                |
| Pipeline package       | The engine adapter contract, a licence-free `FakeEngine` (a structurally valid tagged PDF that is not PDF/UA conformant), the recipe fingerprint and the tenant-prefixed storage keys, with contract tests. Not yet used by the worker | `services/pipeline/`                                |
| WordPress plugin       | Markdown responses for AI agents and a PDF inventory with CSV export. Sending uploads to the API is off by default and needs an API key                                                                                                | `integrations/wordpress/`                           |
| Marketing site         | Static export with 13 routes, axe and banned-phrase checks. A dev preview is live; production is not deployed                                                                                                                          | `apps/marketing/`                                   |
| Infrastructure as code | Alchemy stacks that typecheck, unit-test and plan offline in CI with no cloud account                                                                                                                                                  | `infra/alchemy/`                                    |

## What is not built

| Capability                                  | State                                                                                                                                  | Plan                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Accessible (tagged) PDF                     | No tagging engine. The tag step and the tagger service return `ENGINE_NOT_CONFIGURED`                                                  | Pipeline Spec 3 (PDFix behind the engine adapter)      |
| Validation, scores, WCAG and PDF/UA results | No validator. The validate step and the validator service report that none is configured                                               | Pipeline Spec 4 (veraPDF and the signed evidence pack) |
| Alt text                                    | No model. The alt text step is skipped and writes nothing                                                                              | Pipeline Spec 6 (Bedrock with review items)            |
| Page-parallel pipeline                      | The single Celery worker is the only processing path                                                                                   | Pipeline Spec 5 (the `remediate` Workflow)             |
| Content-hash cache and Accessible Links     | Documents are keyed by id; nothing hashes the bytes                                                                                    | Pipeline Spec 7                                        |
| HTML validation                             | The HTML export is not checked with axe or the Nu validator                                                                            | Pipeline Spec 8                                        |
| PostgreSQL system of record, tenancy        | PostgreSQL with forced row-level security (Spec 1, PR 124); API and worker cut over (Spec 2). Storage keys are not tenant-prefixed yet | Enterprise readiness specs, ADR-0006 and ADR-0008      |
| Hosting                                     | Designed as Cloudflare with a small AWS slice (ADR-0013); the platform is not deployed                                                 | `docs/AWS-DEPLOYMENT-SPECS.md`                         |
| Notifications                               | The notify step sends nothing                                                                                                          | Pipeline specs                                         |
| Billing                                     | No payment integration                                                                                                                 | Business plan                                          |

## How to check

```bash
make dev                                   # start the local stack
pytest services/worker/tests/test_no_mock_outputs.py   # the worker publishes only what it produced
grep -rn '"overall": 92' services/         # returns nothing
```
