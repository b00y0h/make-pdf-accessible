# mpa-triage

The triage rules engine (`docs/INVENTORY-TRIAGE-SPECS.md`, Spec 3): for each inventoried document, decide what to do with it (delete, archive, convert to HTML, remediate the PDF, review, or exempt), why, and what it costs. Pure Python with no database or network access: the API's `POST /v1/triage/run` (`services/api/app/services/triage.py`) feeds it rows and appends the results to `triage_decisions`.

| Module                | What it holds                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `mpa_triage.features` | Features from an `inventory_items` row and the tenant (own domains, CMS file hosts, compliance date); unknown values stay `None`            |
| `mpa_triage.expr`     | The condition language: comparisons, `in`, `is null`, `and`/`or`/`not`, three-valued logic; no calls or attributes                          |
| `mpa_triage.rules`    | Loads `rules/<version>.yaml`, validates it, and decides: first matching decision rule wins, priority-only rules can only raise the priority |
| `mpa_triage.classify` | Document type from a fixed label set (`keyword` locally, `bedrock` with `BEDROCK_MODEL_CLASSIFY`); any failure is `unknown`                 |
| `mpa_triage.cost`     | Price per page by plan (same on both paths, business plan section 5) and the manual benchmark ($5 a page)                                   |

## Rules

`rules/v1.yaml` holds the PRD's rules plus `R-ENC-01` (encrypted files go to review) and `R-UNK-01` (nothing known: review). A missing feature is `null`, a comparison with `null` is unknown, and a rule fires only when its condition is true, so a rule never deletes a document because its usage is unknown. A rules change is a new file (`v2.yaml`, chosen with `TRIAGE_RULES_VERSION`), and each decision records the version that made it.

Decisions are recommendations: a person confirms them, and nothing here deletes or moves a file. Citations point counsel at the regulation; they are not legal advice.

## Develop

```bash
make test-triage
# or
cd services/triage && pip install -e ".[dev]" && mypy && pytest -q
```

## Running against Postgres

`mpa_triage.store` (install the `db` extra) reads a site's items and writes rules decisions inside a tenant transaction. The crawler service runs it after each crawl (`POST /triage-batch`). It skips items whose newest decision came from staff, and with `skip_unchanged` it writes no row when the result matches the item's newest rules decision.
