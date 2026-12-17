# Make PDF Accessible — Enterprise Readiness Implementation Specs

These specs implement `docs/ENTERPRISE-READINESS-PRD.md` (ADR-0006, ADR-0007, ADR-0008, ADR-0010, ADR-0013). Starting state: BetterAuth in the dashboard with HS256 JWTs validated by the API, a Cognito pool provisioned but unused by the dashboard, MongoDB in development with DocumentDB and DynamoDB in Alchemy and a dual-write layer, quotas and API keys without billing, admin/viewer roles, no audit log, no SLOs.

Environment and state work (accounts, backends) is in `docs/AWS-DEPLOYMENT-SPECS.md`. Hosting follows ADR-0013: the API runs in a Cloudflare Container behind an edge Worker, scheduled jobs are Worker cron triggers, files are in R2, and AWS keeps only KMS, the Object-Locked buckets, Bedrock and (if ADR-0007 is accepted) Cognito.

Infrastructure paths follow ADR-0012 (Alchemy): an `infra/alchemy/src/platform/<name>.ts` row is a module the platform stack (`infra/alchemy/stacks/platform.ts`) composes, created when its step needs it; per-environment settings live in `infra/alchemy/src/config.ts`. Terraform resource names in these specs (`aws_*`) mean the equivalent Alchemy resource (`AWS.*`). The legacy Terraform platform root was removed unapplied, so rows that delete or edit its files (DocumentDB, OpenSearch, Lambda layers, v1 Step Functions) are done; recreate only what a spec still needs. CI checks every stack with an offline `alchemy plan`; see `infra/alchemy/README.md` for what runs locally and what needs AWS.

---

## Spec 1 — Managed PostgreSQL, migrations framework and core tenancy tables

### Problem

There is no relational system of record and no migration tool for the API (Prisma was removed from the dashboard on 2026-09-28). Target: a managed PostgreSQL database per environment, chosen in this spec, reached from Workers through Hyperdrive and from Containers over TLS; Alembic migrations in the shared `services/db` package (`mpa_db`, used by the API and the pipeline); and the `tenants` (with `slug`, `plan`, `kms_key_arn`, `evidence_retention_years` default 3), `users`, `user_identities`, `memberships` and `api_keys` (with `tenant_id`) tables with row-level security. `audit_log` is created by Spec 4, not here.

Provider (ADR-0006, ADR-0013): **Neon**, chosen 6 December 2026, in AWS `us-east-1`. Still confirm before prod: point-in-time recovery of at least 7 days (35 in prod) on the chosen plan, the current SOC 2 Type II report and the DPA.

Layout and roles:

- Projects: `pdf-accessibility-nonprod` with branches `dev` and `staging` (staging created empty, not branched from dev, so it holds no dev data or passwords), and `pdf-accessibility-prod` with branch `main`. `@alchemy.run/neon` (same pinned version as the other providers) can manage them in `database.ts`, with a `NEON_API_KEY` per environment; until then they are created by hand.
- `migrator`: the database owner, created in the Neon console (it joins `neon_superuser`). Alembic runs as `migrator` on the **direct** endpoint. Tables use `FORCE ROW LEVEL SECURITY`, so ownership does not bypass the policies.
- `app_rw`: created by `0001_core.sql` with `NOLOGIN NOBYPASSRLS`, no password and only the grants it needs, never in the console, because console roles get `BYPASSRLS` through `neon_superuser`; the migration fails if the role can bypass RLS or belongs to another role. It is enabled once per branch with `mpa-db set-app-password` (`ALTER ROLE app_rw LOGIN PASSWORD`, sent as a SCRAM verifier), since a migration must not hold a secret and a Neon branch copies its parent's roles and passwords.
- Connections: Hyperdrive uses `app_rw` on the **direct** endpoint (Hyperdrive pools itself; a pooled origin double-pools). The API and pipeline Containers use `app_rw` on the **pooled** endpoint (`-pooler` host, PgBouncer transaction mode), which is safe because tenant context is `SET LOCAL` inside each transaction. Every string uses `sslmode=require`.
- Secrets, per GitHub `<env>-infrastructure` environment: `DATABASE_MIGRATOR_URL` (direct, `migrator`), `DATABASE_APP_URL` (direct, `app_rw`, the Hyperdrive origin) and `DATABASE_APP_POOLED_URL` (pooled, `app_rw`, for Containers). `database.ts` puts the app strings into Hyperdrive and Secrets Store at deploy. Locally they go in `infra/alchemy/.env` (git-ignored), which `alchemy --env-file` reads.

Connection model: the API and every pipeline Container use an ordinary pool (SQLAlchemy 2 with psycopg) over TLS; Workers use Hyperdrive. Every transaction's first statement is `SET LOCAL app.tenant_id`, which is safe behind both poolers because the setting ends with the transaction. Until ADR-0007 is accepted, the tenant is resolved from `memberships` (for a signed-in user) or from the API key, so RLS does not wait on identity.

### Files to touch

| File                                                                                                                         | Action                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/alchemy/src/platform/database.ts`                                                                                     | Create: the database (or, if the provider has no Alchemy resource, a documented manual step whose connection string is stored as a secret), the Hyperdrive configuration on Neon's direct endpoint, and the `app_rw` (pooled) connection secret for Containers in Secrets Store; the `migrator` string stays in GitHub for the migration job |
| `infra/alchemy/src/platform/kms.ts`                                                                                          | Create: one tenant data key per tier (`team`, `campus`) and a module for a dedicated key per System tenant, each with key-policy conditions on `kms:EncryptionContext:tenant_id`; `tenants.kms_key_arn` picks the key                                                                                                                        |
| `infra/alchemy/src/platform/api.ts`                                                                                          | Create: the API Container application and the edge Worker that fronts it, with `DATABASE_URL` (the `app_rw` secret) passed to the Container                                                                                                                                                                                                  |
| `services/db/src/mpa_db/{tenant,engine,rls_check,seed,cli}.py`; `services/api/app/db/__init__.py`                            | Done: the shared package `mpa_db` holds the transaction helper (`tenant_transaction`, whose first statement is `set_config('app.tenant_id', ..., true)`), API key and membership resolution, the RLS check, the local seed and the `mpa-db` CLI; the API wraps it in `app/db` and reports Postgres in `/health`                              |
| `services/db/alembic.ini`, `services/db/src/mpa_db/migrations/env.py`, `services/db/src/mpa_db/migrations/sql/0001_core.sql` | Done: Alembic revisions that each run a plain SQL file; forward-only                                                                                                                                                                                                                                                                         |
| `services/api/app/config.py`                                                                                                 | Add `database_url`; remove Mongo settings after Spec 2                                                                                                                                                                                                                                                                                       |
| `services/db/tests/test_isolation.py`                                                                                        | Done for the database layer: two tenants over every tenant-scoped table, as `app_rw`. Route-level tests follow when the routes move to Postgres (Spec 2)                                                                                                                                                                                     |
| `.github/workflows/required-checks.yml`                                                                                      | Done: job `db-tests` (Postgres 17 service, non-superuser `migrator`, `mpa-db migrate` then `mpa-db check-rls`, which fails on a table without forced RLS or without a tenant policy, then the tests); part of `All Required Checks`                                                                                                          |

### Acceptance criteria

1. `alembic upgrade head` creates the tables with RLS enabled and forced, and the `app_rw` role; the CI check passes.
2. The API connects as `app_rw` with the connection string from Secrets Store (never in code or plain environment files), and every transaction's first statement is `SET LOCAL app.tenant_id`.
3. `test_rls.py`, connected as `app_rw`, passes for every route.
4. ADR-0006 records the chosen provider and why.

### Implementation

1A. `rls.py` middleware resolves the tenant from the caller's membership or API key, and every query runs inside the shared helper's transaction, which runs `SET LOCAL app.tenant_id = :tenant_id` first (per transaction, never per connection); background jobs and pipeline Containers call the same helper explicitly.
1B. Every tenant-scoped table: `alter table t enable row level security; create policy tenant_isolation on t using (tenant_id = current_setting('app.tenant_id', true)::uuid);` plus `force row level security`.

---

## Spec 2 — Migrate documents, jobs, alt text, API keys and demo sessions off MongoDB

### Problem

`services/shared/mongo/{documents,jobs,alt_text,api_keys,demo_sessions}.py` and `services/shared/persistence.py` (dual write) back the API and worker; the dashboard reads Mongo through `dashboard/src/lib/mongodb.ts`. Target: repositories over PostgreSQL and removal of Mongo, DocumentDB, OpenSearch and the DynamoDB tables. Nothing has been deployed, so there is no data to migrate (ADR-0006); development seed data is recreated in Postgres.

### Files to touch

| File                                                                                                                                                                  | Action                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/db/src/mpa_db/migrations/sql/0002_documents_jobs.sql`                                                                                                       | Done: `documents`, `jobs`, `artifacts`, `review_items`, `evidence_packs`, `document_locations` (schemas from the pipeline PRD), plus the pipeline's `page_tasks`, `artifact_index` and `idempotency_keys`; composite `(tenant_id, id)` foreign keys                                                                                                                                            |
| `services/api/app/repositories/{documents,jobs,artifacts,api_keys}.py`                                                                                                | Done (migration `0003_api_cutover`): repositories over PostgreSQL in `services/shared/repositories/` (documents, API keys, demo sessions, alt text, and `api_records` for AI feedback, calibration and client registrations), shared by the API and worker; tenant context in `services/shared/tenancy.py`. Jobs are written only by the pipeline's Workflow, so the API has no job repository |
| `services/shared/persistence.py`                                                                                                                                      | Done: deleted with `feature_flags.py`; callers import the repositories directly                                                                                                                                                                                                                                                                                                                |
| `services/shared/mongo/**`, `packages/schemas/mongo/**`, `scripts/mongo-init/**`, `scripts/seed-dev-data.py`, `scripts/simple-seed.py`, `test_mongodb_integration.py` | Done: deleted; `make seed` runs `db-setup` (migrate and seed the demo tenant)                                                                                                                                                                                                                                                                                                                  |
| `services/worker/src/pdf_worker/aws/dynamodb.py` and every DynamoDB caller                                                                                            | Delete (still to do); nothing is created in DynamoDB except the Alchemy state tables. Pipeline tables (`page_tasks`, `artifact_index`, `idempotency`, `crawl_frontier`) are Postgres tables from the pipeline and inventory specs                                                                                                                                                              |
| `dashboard/src/lib/mongodb.ts`                                                                                                                                        | Done: deleted with the unused Mongo login route; the dashboard reads through the API only                                                                                                                                                                                                                                                                                                      |
| `docker-compose.yml`, `Makefile`                                                                                                                                      | Done: `mongo` and `mongo-express` removed; `postgres-auth` kept (BetterAuth's database, removed by Spec 3 once ADR-0007 is accepted)                                                                                                                                                                                                                                                           |
| DocumentDB, OpenSearch and Lambda-layer infrastructure                                                                                                                | Already gone: the Terraform root was removed unapplied and none of it was ported to Alchemy (ADR-0012)                                                                                                                                                                                                                                                                                         |
| `DOCUMENTDB_SETUP.md`                                                                                                                                                 | Done: deleted; note in `infra/alchemy/README.md`                                                                                                                                                                                                                                                                                                                                               |

### Acceptance criteria

1. `grep -rn "pymongo\|motor\|MONGODB" services/ dashboard/src | wc -l` is 0 after cutover.
2. `make up` seeds development data into Postgres and the dashboard lists documents through the API.
3. `grep -rn "dynamodb\|documentdb\|opensearch" services/ dashboard/src | wc -l` is 0.

---

## Spec 3 — Identity: dashboard, API, per-tenant SSO

**Status update 2026-12-07:** ADR-0007 is accepted with BetterAuth on a Cloudflare Worker instead of Cognito, and the first part of this spec is built: `workers/auth` (sign-in, SAML and OIDC per tenant, verified domains, SSO requirement, members and roles), migration `0005_identity`, the jobs API on API keys and sessions, and Keycloak test campuses (`docs/SIGN-IN.md`). Still to do: the dashboard on the auth Worker with members, domains and SSO pages; the FastAPI API checking sessions through the auth Worker in place of HS256; TOTP for privileged password accounts; the Alchemy resources. The Cognito text below is the superseded draft, kept for its file list.

**Earlier status: on hold with ADR-0007.** Do not build this spec until ADR-0007 is revised to the research model (`docs/research/identity-options-2026-10.md`; section 7 of `docs/ADR-COMPLETION-PLAN.md`) and accepted after Prototype 2 passes. The file list below is the pre-research draft; the research rejects two parts of it (see the notes in the table), and the spec is rewritten when the ADR is. Under ADR-0013 Cognito stays in the AWS slice with no VPC; any Cognito trigger it keeps (pre-sign-up, pre-token) runs as an AWS Lambda function, the only Lambdas the platform would have, and reaches the database over TLS. The hosted UI's custom domain needs its ACM validation record in the Cloudflare-hosted zone.

### Problem

Three identity systems. Target: Cognito hosted UI (PKCE) in the dashboard, RS256 validation in the API, per-tenant SAML/OIDC providers created through the API, MFA for privileged local users.

### Files to touch

| File                                                                                                                                                                                                                                                        | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/alchemy/src/platform/cognito.ts`                                                                                                                                                                                                                     | Hosted UI custom domain `auth.<domain>` with the ACM cert; app clients `dashboard` (PKCE, no secret) and `lti`; MFA optional pool-wide (enforced per role in the app); remove the hard-coded `ExampleSAML` provider. _Rejected by the research, to be replaced in the rewrite:_ `advanced_security_mode = ENFORCED` (needs the Plus plan) and a `pre_token_generation` Lambda that injects `tenant_id` and `role` claims (the API resolves them from `memberships` instead) |
| `services/functions/auth_token/main.py`                                                                                                                                                                                                                     | Create: pre-token-generation trigger reading `memberships`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `services/api/app/auth.py`                                                                                                                                                                                                                                  | Replace HS256 validation with JWKS RS256 (cached keys); resolve `tenant_id` and `role` from claims; keep API-key path                                                                                                                                                                                                                                                                                                                                                       |
| `services/api/app/routes/auth.py`                                                                                                                                                                                                                           | Delete sign-up/sign-in (hosted UI owns them); keep `/v1/auth/me`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `services/api/app/routes/tenants.py`                                                                                                                                                                                                                        | Create: `GET/PATCH /v1/tenants/me`, `POST /v1/tenants/me/sso`, `POST /v1/tenants/me/sso/test`, members and roles                                                                                                                                                                                                                                                                                                                                                            |
| `services/api/app/services/cognito_sso.py`                                                                                                                                                                                                                  | Create: `CreateIdentityProvider`, `UpdateUserPoolClient` supported providers, domain → provider mapping                                                                                                                                                                                                                                                                                                                                                                     |
| `dashboard/src/lib/auth-server.ts`, `auth-client.ts`, `auth-middleware.ts`, `auth.ts`, `auth-unused.ts`, `dashboard/better-auth_migrations/**`, `dashboard/src/app/api/auth/**`, `dashboard/src/app/sign-in/page.tsx`, `dashboard/src/app/sign-up/page.tsx` | Delete                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `dashboard/src/lib/auth/cognito.ts`, `dashboard/src/middleware.ts`                                                                                                                                                                                          | Create/rewrite: PKCE login with the hosted UI, token storage in httpOnly cookies via a small route handler, refresh, logout                                                                                                                                                                                                                                                                                                                                                 |
| `dashboard/src/app/(dashboard)/settings/sso/page.tsx`, `.../settings/members/page.tsx`                                                                                                                                                                      | Create                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `dashboard/package.json`                                                                                                                                                                                                                                    | Remove `better-auth`, `@better-auth/cli`, `prisma`, `@prisma/client`, `aws-amplify` if unused; add `oidc-client-ts` or `openid-client`                                                                                                                                                                                                                                                                                                                                      |
| `docker-compose.yml`                                                                                                                                                                                                                                        | Remove `API_JWT_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`, `BETTER_AUTH_DASHBOARD_URL`; add `COGNITO_*` (or a local OIDC mock for dev)                                                                                                                                                                                                                                                                                                                                          |
| `services/shared/auth.py`, `services/shared/auth_README.md`                                                                                                                                                                                                 | Update to the JWKS validator shared by functions                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `e2e/shared/auth.ts`, `e2e/dashboard/auth/**`                                                                                                                                                                                                               | Rewrite for the hosted UI flow (use a test user pool)                                                                                                                                                                                                                                                                                                                                                                                                                       |

### Acceptance criteria

1. Local dev: `make up` starts a mock OIDC provider (or points at a dev Cognito pool) and the dashboard signs in; no `API_JWT_SECRET` exists anywhere.
2. A tenant admin configures SAML with a SimpleSAMLphp test IdP in CI and an Entra ID test tenant in staging; JIT users get `viewer`.
3. `owner`, `admin` and `billing` local users are forced to enroll TOTP on first login.
4. The API rejects HS256 tokens and accepts RS256 tokens with the correct `aud` and `iss`.

### Implementation

3A. Token claims: `custom:tenant_id`, `custom:role` set by the pre-token trigger from `memberships`; the API treats claims as authoritative for the request and re-reads memberships on role changes (short token TTL of 15 minutes).
3B. Identifier-first login: `/sign-in` asks for e-mail, looks up `sso_configs.domains`, and redirects to the hosted UI with `identity_provider=<provider>` when enforced.

---

## Spec 4 — Audit log, usage metering and plan enforcement

**Usage meters (2026-12-17):** `usage_meters` (migration 0027) keeps running totals per job, stage, meter and model: pages (tag, ocr, and `job` for pages delivered), figures, QA elements, busy time in milliseconds and model input/output tokens. The pipeline Worker's event consumer meters each job event the first time it is stored (`workers/pipeline/src/usage.ts`), so a redelivery adds nothing. `GET /v1/usage?days=` serves the tenant's totals to the dashboard's Settings > Usage by stage; operators see every tenant on the admin overview through the auth Worker's `GET /v1/admin/overview` (platform_admin_read on usage_meters, jobs and documents). No prices are applied yet: the meters are quantities, and a per-page cost needs the PDFix and Bedrock rates once they are known.

### Problem

No audit trail; quotas count but do not meter; nothing to invoice against. Target: `audit_log` writes from a shared middleware and DB triggers; `usage_meters` written by the pipeline and crawler; plan limits enforced at ingest.

### Files to touch

| File                                                                                                     | Action                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/db/src/mpa_db/migrations/sql/NNNN_audit_usage.sql` (next free number)                          | Create: `audit_log` (partitioned by month; this spec is its only owner), `usage_meters` (partitioned), `plan_limits` keyed on the tiers `free`, `team`, `campus`, `system`, carrying both `max_concurrent_jobs` and `page_concurrency` |
| `services/api/app/middleware/audit.py`                                                                   | Create: records actor, action (derived from route + method), target, before/after (redacted)                                                                                                                                           |
| `services/api/app/main.py`                                                                               | Add the middleware                                                                                                                                                                                                                     |
| `services/api/app/routes/audit.py`, `services/api/app/routes/usage.py`                                   | Create                                                                                                                                                                                                                                 |
| `services/shared/quota_enforcement.py`, `services/api/app/quota.py`, `services/api/app/routes/quotas.py` | Rewrite over `plan_limits` and `usage_meters` (the single source of limits; delete the duplicate limits in `quota.py` and the worker); concurrent jobs enforced at submission; 80% soft-limit e-mail                                   |
| `services/pipeline/src/mpa_pipeline/evidence/assemble.py`, `services/crawler/sink.py`                    | Write `usage_meters` rows (page, tokens, container vCPU seconds, bytes)                                                                                                                                                                |
| `dashboard/src/app/(dashboard)/settings/audit/page.tsx`, `.../usage/page.tsx`                            | Create                                                                                                                                                                                                                                 |
| `infra/alchemy/src/platform/evidence.ts`, `workers/jobs/src/audit-export.ts`                             | Add the `audit_exports` S3 bucket with Object Lock beside the evidence bucket (ADR-0013); a monthly Worker cron trigger that asks the API to export                                                                                    |

### Acceptance criteria

1. Every mutating route produces one `audit_log` row (a test iterates the OpenAPI spec and asserts coverage).
2. Usage per job matches the pipeline's cost breakdown; the usage page and `GET /v1/usage` agree.
3. A tenant at its page limit gets HTTP 402 with `upgrade_url` from `POST /v1/jobs`; the crawler stops at its page cap.

---

## Spec 5 — Stripe billing

### Problem

No billing. Target: Stripe products and prices mirroring the published list, Checkout for Team, invoicing for Campus/System, usage-based overage through Stripe meters, and the billing settings page.

### Files to touch

| File                                                      | Action                                                                                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `services/api/app/routes/billing.py`                      | Create: plan, portal session, checkout session, invoices; Stripe webhook receiver with signature verification                             |
| `services/api/app/services/stripe_service.py`             | Create: customer sync, subscription state → `tenants.status`, nightly meter reporting job                                                 |
| `services/api/app/jobs/billing_meter.py`                  | Create: job that reports overage from `usage_meters` to Stripe meters, run by the API Container                                           |
| `infra/alchemy/src/platform/secrets.ts`                   | Add the `stripe` Secrets Store secret (keys, webhook secret)                                                                              |
| `workers/jobs/src/schedules.ts`                           | Nightly Worker cron trigger that calls the meter job                                                                                      |
| `dashboard/src/app/(dashboard)/settings/billing/page.tsx` | Create                                                                                                                                    |
| `docs/business/BUSINESS-PLAN.md` §5                       | Source of truth for prices; `services/api/tests/test_pricing_sync.py` asserts the Stripe price ids map to the listed amounts in test mode |

### Acceptance criteria

1. Stripe test-clock scenarios for upgrade, downgrade with proration, overage invoice, failed payment and dunning pass in CI (recorded fixtures).
2. `tenants.status` transitions on webhooks; suspended tenants get 402 on job creation but can still read evidence.

---

## Spec 6 — SLOs, alarms, DR and status page

### Problem

No SLO definitions or DR. Target: SLO metrics and burn-rate alerts, backups outside the primary storage, a tested restore runbook, and a status page.

### Files to touch

| File                                                                                         | Action                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/alchemy/src/platform/monitoring.ts`                                                   | SLO metrics from Workers Analytics Engine (availability from edge Worker 5xx, job success from Workflow outcomes, latency from a custom metric) and burn-rate alerts through Cloudflare notifications to the on-call channel                                                              |
| `infra/alchemy/src/platform/replication.ts`                                                  | Create: evidence and audit-export S3 cross-region replication (Object Lock carried over); a scheduled copy of R2 originals and artifacts to a second R2 bucket in another jurisdiction or location hint; the database provider's cross-region backups; KMS multi-region keys where needed |
| `infra/alchemy/src/platform/providers.ts`                                                    | Add the `aws.secondary` provider (us-west-2) for evidence replication and keys                                                                                                                                                                                                            |
| `docs/runbooks/restore.md`, `docs/runbooks/incident-response.md`, `docs/runbooks/on-call.md` | Create                                                                                                                                                                                                                                                                                    |
| `.github/workflows/synthetics.yml`                                                           | Create: scheduled smoke checks of `/health`, dashboard and marketing site; updates the status page via API                                                                                                                                                                                |

### Acceptance criteria

1. Burn-rate alarms page on-call when the 30-day error budget burns at 14.4× for 1 hour or 6× for 6 hours.
2. A staging restore from the secondary region completes within 4 hours in a recorded game day.

---

## Spec 7 — Compliance program scaffolding

### Problem

No policies, ACR, HECVAT or SOC 2 evidence. Target: the documents and CI controls the PRD lists.

### Files to touch

| File                                                                                                                                                         | Action                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/policies/*.md` (access-control, change-management, incident-response, vendor-management, data-classification, business-continuity, secure-development) | Create                                                                                                                                                                      |
| `docs/compliance/HECVAT.md`, `docs/compliance/security-whitepaper.md`, `docs/compliance/subprocessors.md`, `docs/compliance/ACR.md`                          | Create; the subprocessors are Cloudflare, AWS and the database provider (ADR-0013), and the residency answer states where Workers, Containers and R2 process and store data |
| `.github/workflows/security-scan.yml.disabled`, `ecr-security-scan.yml.disabled`                                                                             | Rename to enable and point the image scan at the Container images instead of ECR; fix whatever broke them                                                                   |
| `.github/CODEOWNERS`, `.github/pull_request_template.md`                                                                                                     | Create: review requirements and the legal/copy checklist                                                                                                                    |

### Acceptance criteria

1. Every policy has an owner, review date and version; the compliance automation platform reads them from the repo.
2. Container and dependency scans run on every PR and block on critical findings.

---

## Suggested execution order

1. Spec 1 first — everything else needs the database and RLS.
2. Spec 2 — the Mongo cutover; do it before the pipeline specs add tables, so there is one schema.
3. Spec 3 — identity; on hold until ADR-0007 is accepted. Specs 1, 2 and 4 do not wait for it: they resolve the tenant from memberships and API keys.
4. Spec 4 — audit and metering depend on Spec 1; the actor is the current user id from BetterAuth until Spec 3 lands.
5. Spec 5 — billing depends on Spec 4's meters.
6. Spec 6 — reliability work is independent and can proceed alongside 4 and 5.
7. Spec 7 — scaffolding is documentation; start early, finish after the controls in 3, 4 and 6 exist.

Net effect: one database with enforced tenant isolation, campus SSO, an audit trail, metered usage that bills itself, defined SLOs with DR, and the documents procurement asks for.
