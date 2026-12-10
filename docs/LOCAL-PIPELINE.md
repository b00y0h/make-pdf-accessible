# Run the remediation pipeline locally

One command starts the whole pipeline on your machine: upload a PDF, watch it go through split, per-page tagging, merge, veraPDF validation and the signed evidence pack, and download the result. Nothing touches a Cloudflare or AWS account and nothing costs money.

```bash
make local
```

Then open **http://localhost:8787/**, sign in as **demo@example.com** with the password **demo-password-1**, choose **New job**, pick a PDF and press **Upload and remediate**. The console opens that job's page and refreshes it while the job runs. Sign-in, campus SSO and API keys are described in [SIGN-IN.md](SIGN-IN.md).

## Inspect a job

The console's **Jobs** list links each job to its page (`http://localhost:8787/#/jobs/<id>`), which shows:

- **Steps**: split, pages, merge, validate, evidence and finish, each with its status, number of attempts, start time, duration and a timeline bar. A step with more than one attempt was retried; a failed attempt shows its error code.
- **Engines** (when `COMPARE` is set): each engine's result for the whole document, side by side.
- **Pages**: every page's status and attempts, with retried and failed pages marked. Open a failed page's result to see each attempt and its error. There is one group of columns per engine, so when a second engine runs the same page the two sit side by side. **source** and **tagged** download the page before and after tagging; **ocr** and **described** download it after OCR and after alt text. The **OCR** column shows a scanned page's mean word confidence and word count, and the **Figures** column how many figures got alt text and how many wait for review.
- **Alt text and review**: every figure's alt text (or long description, or a decorative mark), its confidence, who wrote it (the stub or Claude) and the crop it was written from, plus the scanned pages whose OCR needs a check. Machine alt text is never final: each figure becomes an open `review_items` row, and the page says so.
- **Validation**: whether veraPDF judged the output compliant, rules and checks passed and failed, and a table of the failed rules (clause, test, failed checks, description).
- **Evidence pack**: the manifest, and a fresh check of it: the signature is verified against the signing key, every file in the pack is hashed again, and the artifacts it lists are compared with the copies in R2.
- **Downloads**: the original, the output, the veraPDF report, and the whole view as JSON.

The same data is one API call, `GET /v1/jobs/<id>/inspect`, whose shape (`JobInspection`) is defined in `workers/pipeline/src/inspection.ts` for the dashboard to reuse. Step and page timings come from the `job_events` table, which the `job-events` Queue consumer fills from the Workflow's events.

Stop everything with Ctrl-C. Postgres keeps running in Docker (`docker compose stop postgres` stops it).

## What you need

| Tool                       | Version | Why                                                                                                                                              |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Docker (Desktop or Engine) | any     | Postgres 17, the veraPDF validator and moto (S3 and KMS stand-ins)                                                                               |
| Node.js                    | 22.12+  | `wrangler dev`, which runs the Worker on the real Workers runtime                                                                                |
| pnpm                       | 8+      | the Worker's dependencies (`corepack enable` installs it)                                                                                        |
| Python                     | 3.11+   | the pipeline service; with [uv](https://docs.astral.sh/uv/) (`brew install uv`) the script fetches the pinned 3.12 itself, since macOS ships 3.9 |
| Tesseract                  | 5+      | OCR for scanned pages (`brew install tesseract`); without it scanned pages are tagged without OCR and the console says so                        |

The first run takes a few minutes: it builds the validator image (Java and veraPDF), creates `services/pipeline/.venv` and installs the Worker's packages. Later runs start in seconds.

## What runs

```
browser / curl
     │  POST /v1/jobs (PDF)
     ▼
pipeline Worker (wrangler dev, :8787) ── Postgres 17 (:5432, row-level security)
  jobs API: hash, cache lookup ──────── R2 buckets (local, .wrangler/state)
  remediate Workflow:
    split ─► page 1 … page N (at most page_concurrency at once) ─► merge
             each page: OCR (no text layer only) ─► tag ─► describe (alt text)
          ─► validate ─► evidence ─► finish
     │                      │            │
     ▼                      ▼            ▼
pipeline service (:8080)  validator   evidence step (in the pipeline service)
split, ocr-page, tag-page veraPDF     signs with KMS, writes S3 Object Lock
describe-page, merge      (:8090)     moto (:5050)
FakeEngine, Tesseract
```

| Piece                 | Where                                                      | Deployed as (ADR-0013)                                   |
| --------------------- | ---------------------------------------------------------- | -------------------------------------------------------- |
| Jobs API and Workflow | `workers/pipeline` (TypeScript)                            | a Worker with the `remediate` Workflow                   |
| Pipeline service      | `services/pipeline`, `python -m mpa_pipeline.tasks.server` | the `pipeline` Container (`Dockerfile.pipeline`)         |
| Validator             | `services/pipeline`, `Dockerfile.validator-verapdf`        | the `validator-verapdf` Container                        |
| Evidence store        | moto in Docker                                             | S3 with Object Lock and KMS in the AWS account           |
| Database              | Postgres 17 in Docker, migrated by `services/db`           | Neon through Hyperdrive                                  |
| Files                 | local R2 under `workers/pipeline/.wrangler/state`          | R2 buckets `incoming`, `originals`, `artifacts`, `pages` |
| Crawler               | `services/crawler`, `python -m mpa_crawler.server` (:8081) | the `crawler` Container (`services/crawler/Dockerfile`)  |

### Crawls

`POST /v1/sites/<site id>/crawls` starts the `crawl` Workflow, which calls the crawler service in batches of 500 fetches until the site is done; `GET /v1/crawls/<id>` shows progress and `POST /v1/crawls/<id>/cancel` stops it. Sites are added with `POST /v1/sites` (`{"base_url": "https://www.example.edu"}`) on this Worker or the API service, or straight in Postgres. Locally the crawler may fetch sites on `localhost` (`MPA_CRAWLER_ALLOW_PRIVATE=1`); deployed it refuses private addresses. Crawls are capped per plan: free 1,000 fetches, Team 20,000, Campus 250,000.

An Accessible Link serves the remediated version of any inventoried PDF: `GET /v1/links/<tenant id>/<sha256>` needs no key. The first request fetches the document from its recorded address, checks that its bytes still match the hash, starts a job and answers 202 with a "preparing" page that checks again every 15 seconds; later requests stream the remediated PDF. A document whose bytes have changed gets a "this document has changed" page until the next crawl records the new hash. The document's latest triage decision picks the version: one triaged `convert_html` is made with the `html_first` profile and served as its HTML page (under a CSP that allows no scripts), and `?format=pdf` returns the tagged PDF that page was built from.

After a crawl the Workflow triages the site. The results are read from the same Worker (scope `inventory:read`):

| Route                                                                                  | What it returns                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/sites`, `GET /v1/sites/<id>`                                                  | the sites, or one with its last crawl                                                                                                                                                                                             |
| `GET /v1/sites/<id>/inventory?decision=&q=&cursor=&limit=`                             | the documents, priority 1 first and largest first, 50 a page (`next_cursor`)                                                                                                                                                      |
| `GET /v1/sites/<id>/triage`                                                            | items, pages and estimated cost by decision, priced on the tenant's plan                                                                                                                                                          |
| `GET /v1/sites/<id>/plan.csv`                                                          | the plan as a spreadsheet                                                                                                                                                                                                         |
| `GET /v1/sites/<id>/plan.pdf`                                                          | the plan as an accessible PDF (PDF/UA-1)                                                                                                                                                                                          |
| `GET /v1/inventory/items/<id>/decisions`                                               | an item's decision history                                                                                                                                                                                                        |
| `POST /v1/inventory/items/<id>/decisions`                                              | a staff override, `{"decision": "archive", "note": "..."}` (scope `triage:write`)                                                                                                                                                 |
| `POST /v1/sites/<id>/imports?kind=ga4\|server_log\|csv\|siteimprove\|dubbot\|popetech` | attach a GA4 or access-log view count, or a scanner's issue count, from the file in the body (up to 20 MB), then triage again (scope `inventory:write`); `url_column` and `value_column` name the columns when they are not found |
| `PATCH /v1/sites/<id>`                                                                 | change a site's `name`, `status` (`active` or `paused`) or `schedule` (`daily`, `weekly`, `monthly` or `null`); the next scheduled crawl is one period away (scope `inventory:write`)                                             |

Scheduled sites are crawled again by the Worker's hourly cron (minute 17; `SCHEDULE_CRONS` in infra/alchemy, `triggers` in wrangler.jsonc). Each run starts up to 50 due crawls and moves each site's `next_crawl_at` on. Locally, `curl http://localhost:8787/cdn-cgi/local/scheduled` runs the cron once. Each crawl counts its new, changed and removed documents (drift), and the Inventory page shows them under the site.

### Tagging engines

`ENGINE` picks the engine whose output is the job's, and `COMPARE` lists others that tag every page beside it:

```bash
make local                           # fake engine, with the in-house engine beside it (the default)
make local ENGINE=inhouse COMPARE=   # the in-house engine alone
make local ENGINE=inhouse COMPARE=fake
```

- **fake** builds a real structure tree but does not tag page content, so veraPDF reports the output as non-compliant. Every job made with it says so in its `remediation.reason`.
- **inhouse** is the prototype in-house engine (`mpa_pipeline.engines.inhouse`, see [INHOUSE-ENGINE.md](INHOUSE-ENGINE.md)): it marks every piece of page content and builds headings, paragraphs, lists, tables, figures and links. Its layout is `hybrid` (Docling plus our heuristics): the first run installs Docling and downloads its models, about 1 GB, and it needs about 1.5 GB of memory; `MPA_INHOUSE_LAYOUT=heuristic make local` skips both. `MPA_INHOUSE_LAYOUT` and `MPA_INHOUSE_ADVISOR` pass through to it; the advisor's `anthropic` and `bedrock` modes call Claude and cost money, the default `off` does not.

A comparison engine never changes the job: its pages are merged and validated separately, kept in the short-lived `pages` bucket, and shown in the job view's **Engines** table (pages, structure elements, tag time, veraPDF result and failed rules for each engine) and in its own column group under **Pages**. Its files are at `/v1/jobs/:id/compare/:engine/output`, `/v1/jobs/:id/compare/:engine/validation` and `/v1/jobs/:id/pages/:n/tagged?engine=:engine`. A cache hit runs no engine, so upload changed bytes to compare again.

## Use the API

The console is a thin page over the API, so anything it does works from `curl`. Every request needs an API key or a signed-in session ([SIGN-IN.md](SIGN-IN.md)). Locally, use the seeded demo tenant's key; it acts for the demo tenant (`00000000-0000-4000-8000-000000000001`).

```bash
# Every curl below sends the key, e.g. with: alias curl='curl -H "Authorization: Bearer $MPA_KEY"'
export MPA_KEY=mpa_dev_demo_0000000000000000000000000000

# Upload (raw body or multipart). 202 with the job, or 200 at once on a cache hit.
curl -s -H "Authorization: Bearer $MPA_KEY" -F file=@services/pipeline/tests/fixtures/born-digital-40p.pdf http://localhost:8787/v1/jobs

curl -s http://localhost:8787/v1/jobs                    # recent jobs
curl -s http://localhost:8787/v1/jobs/<id>               # status, page counts, validation, evidence
curl -s http://localhost:8787/v1/jobs/<id>/pages         # one row per page: status, attempts, errors
curl -s -o out.pdf http://localhost:8787/v1/jobs/<id>/output
curl -s http://localhost:8787/v1/jobs/<id>/validation    # the veraPDF report
curl -s http://localhost:8787/v1/jobs/<id>/inspect       # everything above in one JSON (JobInspection)
curl -s -o in.pdf http://localhost:8787/v1/jobs/<id>/original
curl -s -o p3.pdf http://localhost:8787/v1/jobs/<id>/pages/3/tagged   # or /source
```

Upload options, as form fields or query parameters:

| Field              | Values                                                                 | Default            |
| ------------------ | ---------------------------------------------------------------------- | ------------------ |
| `profile`          | `pdf_ua1_standard`, `pdf_ua2_math`, `forms`                            | `pdf_ua1_standard` |
| `title`, `lang`    | document title and language                                            | from the PDF       |
| `tier`             | `free` (10 pages at once), `team` (50), `campus` (200), `system` (500) | the tenant's plan  |
| `debug_fail_pages` | e.g. `2` or `3,9`: those pages fail every retry                        | none               |

`tier` and `debug_fail_pages` work only locally. A job with a failed page ends as `partial`: the other pages are merged, the failed ones are listed in `failed_pages`, and the evidence pack records the gap.

Uploading the same bytes with the same settings again is served from the content-hash cache: `cache_hit: true`, no Workflow runs. Change any byte, the profile, the engine or the validator and it runs again.

### Delete a document

```bash
curl -s -X DELETE http://localhost:8787/v1/documents/<document_id>   # 202 with the deletion
curl -s http://localhost:8787/v1/deletions/<deletion_id>             # status and certificate
```

Needs the `documents:delete` scope (owners and admins have it). It removes the original, every output and the working pages from R2, then the document's rows (jobs, pages, artifacts, review items, the cache entry). The finished deletion carries a certificate: what was removed, and any evidence packs kept under Object Lock with the date each expires. A document with a job still running or waiting answers 409 `DOCUMENT_BUSY`. While a deletion is open, uploading the same file answers 409 `BEING_DELETED`. A deletion cut short by a deploy or an error is finished by the hourly sweep.

## Webhooks

A tenant registers endpoints with `POST /v1/webhooks/endpoints` (`{"url": ..., "events": ["job.completed", "job.failed"]}`, scope `webhooks:manage`, which the demo key has). The answer holds the signing secret once; `POST /v1/webhooks/endpoints/<id>/rotate` makes a new one. Each `job.completed`, `job.failed` or `job.partial` event an endpoint subscribes to becomes a delivery: a POST of `{id, type, created_at, tenant_id, data: {job}}` with `X-MPA-Event`, `X-MPA-Delivery` and `X-MPA-Signature: t=<unix seconds>, v1=<hex HMAC-SHA256 of "<t>.<body>">`. Reject a `t` more than five minutes old. A non-2xx answer is retried after 10 s, 1 min, 5 min, 30 min, 1 h, 3 h, 6 h and 12 h, then the delivery is failed. `GET /v1/webhooks/deliveries` lists them, `POST /v1/webhooks/deliveries/<id>/replay` sends one again and `POST /v1/webhooks/endpoints/<id>/test` sends a `webhook.test` event. Locally, plain `http://` endpoints are allowed; deployed stages want `https://` on a public host. Secrets are stored encrypted with `WEBHOOK_KEK` (a fixed value in `wrangler.jsonc` locally, a random one per stage from Alchemy).

## Connectors and publish-back

A CMS plugin acts through a connector key. `POST /v1/connectors` (`{"kind": "wordpress", "external_id": "https://site.example.edu", "config": {"publish": "draft_html", "redirect": true}}`, scope `connectors:manage`) answers the key once; it may run and read jobs, read the inventory and record publications, nothing else. `GET /v1/connectors/me` tells a plugin its key works. After publishing a finished job in the CMS, the plugin records it with `POST /v1/publications` (`{"job_id", "kind": "replace_pdf" | "html_page", "target_url", "redirect_from_url"?}`). The Worker then checks it is live, 5 s later and again after 30 s, 1, 2 and 5 minutes: a replaced PDF must hash the same as the tagged one, and an HTML page must answer 200 with HTML, its old address a 301 or 308 to it. A pass sets `verified_at` and sends `publication.verified` to webhook endpoints that want it; `POST /v1/publications/<id>/verify` checks again now. `POST /v1/connectors/<id>/revoke` stops the key; `POST /v1/connectors/me/revoke` lets a plugin stop its own. `GET /v1/connectors/me` also answers the tenant's name and plan.

The WordPress plugin connects in one click instead of asking for a pasted key (workers/pipeline/src/connect.ts). It sends the admin to `GET /connect/wordpress` with the site's address, its `return_url` and `webhook_url` (both on the site's host), a `state` and an S256 `code_challenge`. Without a session the page sends them to the auth Worker's sign-in (`?mode=signup` puts account creation first, `?email=` fills in the address), then back. **Approve and connect** (`POST /connect/wordpress`, our own origin only, role with `connectors:manage`) creates the connector, or re-keys the one for the same address and revokes its old key, sets up or re-keys a webhook endpoint for `webhook_url` (skipped when the stage refuses the URL, such as plain http on a deployed stage), and redirects to `return_url?code=…&state=…`. The code is the key and secret sealed with `WEBHOOK_KEK` (AES-GCM), valid five minutes; `POST /v1/connect/token` (`{"code", "code_verifier"}`, no key needed) opens it only for the matching verifier. Try it with `make wordpress` (see integrations/wordpress/README.md).

## Check it end to end

With `make local` running, in a second terminal:

```bash
make local-e2e
```

It checks Pipeline Spec 5's acceptance criteria against the running stack: a 40-page PDF completes with 40 succeeded pages, page concurrency stays within the tier's limit, a page that fails every attempt makes the job `partial`, a second upload of the same bytes is a cache hit with no Workflow, encrypted and non-PDF uploads are refused, the job carries the veraPDF report and a signed evidence pack, and a scanned document gets OCR on its text page and review-flagged alt text on its picture page. It also crawls the crawler's fixture site through the `crawl` Workflow (50 documents), cancels a second crawl, and checks that a site runs one crawl at a time.

## Deploys never fail running work

A long job or crawl must survive a deploy and carry on where it was. Three things keep it so:

- **The Python services drain.** On SIGTERM (Cloudflare's signal when it replaces a Container) the pipeline and crawler servers finish the requests they are running, answer new ones `503 DRAINING`, and then exit (`drain.py` in each service; `DRAIN_TIMEOUT_SECONDS`, default 840, under Cloudflare's 15 minutes).
- **The Worker waits out restarts.** `callPipeline` and `callCrawler` resend a request that met a draining, starting or disconnected Container, or a Durable Object reset by a deploy, inside the same step attempt (`workers/pipeline/src/restarts.ts`), so a deploy costs no step retry. `make local-e2e` restarts both services in the middle of a job and of a crawl (`tests/test_restarts_local.py`, Linux only).
- **Deployed proof.** Run Infrastructure CI for the pipeline stack in dev or staging with `survival_check` ticked: it starts a 1,500-page job before `alchemy deploy` and fails unless that job finishes after it with every page done (`infra/alchemy/scripts/deploy-survival.mjs`; `SURVIVAL_PAGES` sets the size). If the job ends before the deploy does, the run says it proved nothing. A production pipeline deploy refuses to start unless the latest staging run with `survival_check` passed and no job code (`workers/pipeline`, `workers/auth`, `services/{pipeline,crawler,db,triage}`, `infra/alchemy/src/platform`, tests aside) changed since its commit (`infra/alchemy/scripts/staging-gate.sh`).
- **Running Workflows keep their contract.** An instance started before a deploy goes on with the new code and finds its finished steps by name. `workers/pipeline/workflow-contract.json` records every step name and parameter of the `remediate` and `crawl` Workflows, and `pnpm check` fails when a change renames or drops a step, or adds a required parameter. Keep old step names (or list them under `retired` once no instance can still use them), make new parameters optional, and record additions with `UPDATE_WORKFLOW_CONTRACT=1 pnpm test`. A step's saved result is also handed to the new code as it was, so read older result shapes too when you change one.

## OCR and alt text

Pages with no text layer go through OCRmyPDF and Tesseract first (no Ghostscript: plain PDF output, pdfium rasteriser). The recognised paragraphs go to the engine with the page, so a scanned page is tagged as text rather than as one image. Pages whose mean word confidence is under `OCR_REVIEW_CONFIDENCE` (0.85), or where OCR found no words, get an `ocr_page` review item.

After tagging, the describe step crops each `/Figure` from the page and writes alt text to it. Locally it uses a **stub** that writes a fixed placeholder at 0% confidence, so nothing costs money. To try real descriptions from Claude on Bedrock:

```bash
ALT_TEXT_MODE=bedrock AWS_PROFILE=<your profile> make local
```

That calls `BEDROCK_MODEL_ALT_TEXT` (default `us.anthropic.claude-opus-5-5`) with your AWS credentials, so it costs money, and needs model access in that account (the AWS dev account's Bedrock quota case for Claude 5.x was still open on 2026-12-07). `ALT_TEXT_MODE=off` skips the step. The mode is part of the recipe, so stub output and Claude output never share a cache entry. Every description, stub or Claude, is an open review item until a person approves it (legal review register L10).

## Options

```bash
./scripts/local/start.sh --containers     # run the Python steps as a Cloudflare Container (Docker), as deployed
./scripts/local/start.sh --no-validation  # skip the validator and evidence store (faster first start)
make local-reset                          # delete local R2, Workflow and Queue state first
make db-reset                             # throw the database away and set it up again
```

## Where things are kept

- Database: `make db-psql` opens psql as `app_rw`, so row-level security applies; run `SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', false);` first to see the demo tenant's rows.
- Files: `workers/pipeline/.wrangler/state` (delete it, or use `make local-reset`, to start clean).
- Evidence packs: in moto's S3 bucket `mpa-evidence-local`, which is in memory, so restarting moto empties it.
- Logs: the terminal running `make local` shows the Worker's requests, Workflow steps and job events.

## Troubleshooting

| Symptom                                       | Fix                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `port 5432 is already allocated`              | Another Postgres is running; stop it, or stop the old container with `docker compose down` |
| `password authentication failed for "app_rw"` | The database volume predates `services/db`; run `make db-reset`                            |
| Jobs stay in `splitting`                      | The pipeline service is not running; check the `make local` output for a Python error      |
| `validation.status` is `not_run`              | The validator did not start; check `docker compose --profile pipeline ps`                  |
| `ENCRYPTED_PDF`                               | Remove the password from the PDF first; encrypted files are refused at ingest              |
