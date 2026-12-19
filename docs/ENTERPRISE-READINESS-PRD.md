# Make PDF Accessible — Enterprise Readiness

## Identity, tenancy, permissions, audit, metering, billing, reliability and compliance so a university procurement office can say yes.

**Status:** Draft v1.0 (2026-09-28)
**Parent:** `docs/PLATFORM-PRD.md` (stage Operate)
**Implements ADRs:** ADR-0006 (managed PostgreSQL), ADR-0007 (Cognito identity), ADR-0008 (tenant isolation), ADR-0010 (multi-account environments), ADR-0004 (evidence immutability), ADR-0013 (hybrid Cloudflare and AWS hosting)

---

## CONTEXT

Authentication is split three ways: the dashboard uses BetterAuth (Prisma was removed on 2026-09-28; `dashboard/src/lib/auth-server.ts`, `dashboard/src/lib/auth-client.ts`, `dashboard/better-auth_migrations/`), the API validates BetterAuth HS256 JWTs (`services/api/app/auth.py`) and API keys (`services/api/app/middleware/api_key_auth.py`), and Terraform provisions a Cognito user pool with Google and SAML providers (`infra/terraform/cognito.tf`) that the worker's JWT code targets. Persistence is split as well: MongoDB in development (`services/shared/mongo/`), DocumentDB and DynamoDB in Terraform, PostgreSQL for BetterAuth, OpenSearch Serverless for embeddings. Quotas (`services/shared/quota_enforcement.py`, `services/api/app/routes/quotas.py`) and API keys exist; billing does not (the dashboard shows a placeholder "Professional - $99/month"). RBAC is admin/viewer. The audit log does not exist. Environments share one AWS account with an `environment` variable. There is no SLO definition, no DR runbook and no compliance program.

Higher-education procurement asks for: SSO through the campus IdP (SAML via InCommon/Shibboleth, Microsoft Entra ID, Google Workspace), a VPAT/ACR, HECVAT, SOC 2, a FERPA addendum, data residency and retention statements, an accessibility statement, and an SLA.

The motivating gaps:

1. **Three identity systems and none of them do SAML for customers.**
2. **Four data stores for one product**, with dual-write code (`services/shared/persistence.py`) to keep them in sync.
3. **No billing, no metering to invoice against, no plan enforcement beyond a counter.**
4. **No audit log, no RBAC beyond two roles, no tenant isolation guarantees in storage or keys.**
5. **No environments, SLOs, DR or compliance evidence.**

### Locked Scope Decisions

1. **Identity is not locked yet.** ADR-0007 (Cognito with per-tenant SAML/OIDC federation) is Proposed and on hold until it is revised to the research model and Prototype 2 passes. The Cognito design in Feature 1 is the working direction, not a decision; BetterAuth stays until ADR-0007 is accepted. Until then the API resolves the tenant from `memberships` and API keys, so row-level security does not wait on identity. (ADR-0007)
2. **API keys and connector keys remain our own**, stored hashed, scoped, and tenant-bound (`services/api/app/routes/api_keys.py` is kept and extended).
3. **A managed PostgreSQL service is the system of record**, pipeline state and the artifact index included; MongoDB, DocumentDB, dual-write and OpenSearch Serverless are removed. Row-level security enforces `tenant_id` on every table. Workers reach it through Hyperdrive; the API and pipeline Containers use connection pools over TLS. (ADR-0006, ADR-0013)
4. **Pooled multi-tenancy with tenant-scoped encryption**: one platform, R2 prefixes per tenant reached by Containers only through prefix-scoped temporary credentials, one KMS key per tier (one for Team, one for Campus) and a dedicated key per System tenant wrapping per-object SSE-C data keys, every use carrying a `tenant_id` encryption context; a System-tier customer may also buy a dedicated deployment (its own Cloudflare and AWS accounts). (ADR-0008)
5. **Two workload accounts (dev and prod) under AWS Organizations, mirrored by `nonprod` and `prod` Cloudflare accounts, with staging in the nonprod pair** on its own infrastructure state, data, keys and deploy roles; GitHub OIDC roles per environment for AWS; no long-lived AWS credentials anywhere; Cloudflare API tokens scoped per environment and rotated every 90 days. Staging moves to its own account only if a customer or auditor requires it. (ADR-0010)
6. **Metering is the source of truth for invoices.** Every page processed writes a usage record; Stripe Billing handles subscriptions, invoices, and tax; overages are usage-based line items.
7. **Roles are fixed for v1**: `owner`, `admin`, `editor`, `reviewer`, `viewer`, `billing`. Custom roles are out of scope.
8. **Evidence is immutable**: evidence stays in AWS (ADR-0013), with S3 Object Lock in compliance mode in prod (governance mode in dev and staging), KMS-signed manifests, retention 3 years by default and extendable per tenant up to 7 years, never shortened. (ADR-0004)
9. **We define SLOs before we sell an SLA**; error budgets gate releases.

### What This Is NOT

- Not a custom IdP. We federate; we do not replace campus identity.
- Not per-tenant infrastructure by default; dedicated accounts are a System-tier option, not the architecture.
- Not FedRAMP. Section 508 federal customers are a later market; we design to not preclude it (no public buckets, encryption everywhere, audit logs), but no authorization program is in scope.
- Not a data warehouse or BI tool; Reports stay operational.
- Not self-hosting or on-premises deployment.

---

## SUCCESS CRITERIA

1. A tenant admin can upload SAML metadata (or an InCommon entity id, or Entra ID/Google OIDC settings) in `/settings/sso`, test the connection, enforce SSO for the tenant's domain, and sign in through the campus IdP; JIT-provisioned users land in the `viewer` role until assigned.
2. Every API and dashboard request resolves to exactly one `tenant_id`; a test suite proves a user of tenant A cannot read, list or download any row or object of tenant B through any route, including signed URLs, search and exports.
3. Postgres row-level security is enabled on every tenant-scoped table, and the application connects with a role that cannot bypass it; a migration check in CI fails if a new table lacks the policy.
4. Every state change (documents, decisions, publications, review resolutions, roles, keys, settings, billing) writes an `audit_log` row with actor, tenant, action, target, before/after (redacted for secrets), IP and user agent; the log is exportable and retained 7 years.
5. Usage records exist per page per stage per tenant; the dashboard's usage view, the monthly Stripe invoice and the `usage_meters` table agree to the page; quotas stop new jobs at the plan limit with a clear message and an upgrade path, and overage is billed at the published rate.
6. Plans (Free, Team, Campus, System) and the Verified add-on are configured in Stripe; upgrades, downgrades, proration, failed payments and dunning work end to end in Stripe's test clock scenarios; invoices are downloadable in `/settings/billing`.
7. Dev and prod are separate AWS accounts and staging is isolated inside the dev account (own state, data, keys and roles); `alchemy plan` for prod runs only from `main` or the `prod-infrastructure` environment through the GitHub OIDC plan role; production applies require an environment approval; no IAM user access keys exist in any account.
8. SLOs are defined and measured: API availability 99.9% (30-day), dashboard availability 99.9%, job success rate 99% (excluding customer-caused failures), upload-to-evidence p95 10 minutes for 50-page born-digital documents; dashboards and burn-rate alerts exist; the status page reflects them.
9. Backups: the database's point-in-time recovery (35 days in prod) and cross-region backups; R2 originals and outputs copied daily to a second bucket in another location; S3 cross-region replication for evidence and audit exports; a documented, tested restore achieves RPO 1 hour and RTO 4 hours in a staging game day each quarter.
10. Compliance artifacts exist and are current: ACR/VPAT for the dashboard and marketing site, HECVAT Full, security whitepaper, FERPA DPA template, subprocessors list, accessibility statement, incident response plan; SOC 2 Type I report within 9 months of launch and Type II within 18.
11. Data deletion: a tenant admin can delete a document, a site or the tenant; deletion removes rows, R2 objects (except evidence under retention in S3, which is tombstoned and expires at retention end) and search indexes within 24 hours, and a deletion certificate is issued.
12. Security controls verified in CI and periodically: dependency scanning (existing), container scanning (existing `ecr-security-scan.yml.disabled` re-enabled), secret scanning, IaC scanning (`.checkov.yaml`, `.tflint.hcl`), annual third-party penetration test, quarterly access reviews.

---

## DATA MODEL CHANGES

### New table — `tenants`

```
tenants
  - id: uuid [pk]
  - slug: text [unique]                              // used in Accessible Link
  - name, kind: enum(university, community_college, k12_district, local_government, healthcare, publisher, other)
  - plan: enum(free, team, campus, system)
  - region: text                                     // data residency; v1: us-east-1
  - kms_key_arn: text                                // tier key or dedicated key
  - compliance_date: date                            // default 2027-04-26
  - evidence_retention_years: int [1..7], default 3  // increase-only
  - sso_required: bool
  - stripe_customer_id, stripe_subscription_id: text
  - status: enum(trial, active, past_due, suspended, deleted)
  - created_at, updated_at
```

### New tables — `users`, `memberships`, `sso_configs`

```
users: id, email, name, last_login_at, created_at
user_identities: id, user_id, provider: text, subject: text, created_at   // unique (provider, subject); one user, many sign-in identities
memberships: user_id, tenant_id, role: enum(owner, admin, editor, reviewer, viewer, billing), invited_by, created_at   // pk (user_id, tenant_id)
tenant_invitations: id, tenant_id, email, role, token_sha256, invited_by, created_at, expires_at, accepted_at, accepted_by, revoked_at   // one open invitation per (tenant, email); the link carries the token, only its hash is kept
sso_configs: tenant_id [pk], kind: enum(saml, oidc), cognito_provider_name, metadata_url|metadata_xml_ref, domains: text[], jit_role, enforced: bool, tested_at
```

### New tables — `api_keys` (migrated), `audit_log`, `usage_meters`, `invoices`

```
api_keys: id, tenant_id, name, key_hash, prefix, scopes: text[], kind: enum(user, connector), created_by, last_used_at, expires_at, revoked_at
audit_log: id, tenant_id, actor_user_id|actor_key_id, action, target_type, target_id, before: jsonb, after: jsonb, ip, user_agent, at   // append-only, partitioned by month
usage_meters: id, tenant_id, job_id, document_id, stage, unit: enum(page, token_in, token_out, vcpu_second, byte), quantity, cost_cents, at   // partitioned by month
invoices: id, tenant_id, stripe_invoice_id, period_start, period_end, pages_included, pages_used, overage_pages, total_cents, status
```

### Retired

`dashboard/better-auth_migrations/`, `dashboard/prisma/schema.prisma` Placeholder model, `services/shared/mongo/*`, `services/shared/persistence.py` dual-write, `infra/terraform/documentdb.tf`, `documentdb-test.tf`, `lambda-layers.tf` (DocumentDB utilities), `opensearch.tf`.

---

## FEATURE 1 — IDENTITY AND SSO

_Working direction only: ADR-0007 is on hold, so this feature is not built until it is accepted._

- Cognito user pool per environment (recreated in `infra/alchemy/src/platform/cognito.ts`; the Terraform one was never applied), hosted UI on `auth.makepdfaccessible.com`, app clients for dashboard (PKCE) and LTI tool.
- Per-tenant identity providers created through the API (`POST /v1/tenants/{id}/sso`) using Cognito's `CreateIdentityProvider` with SAML metadata or OIDC settings; identifier-first login by email domain; attribute mapping for email, name, and an optional `eduPersonAffiliation`.
- MFA (TOTP) required for non-federated `owner`/`admin`/`billing` users.
- API: validate RS256 JWTs against the pool's JWKS (replace HS256 in `services/api/app/auth.py`); short-lived access tokens; refresh handled by the dashboard.

## FEATURE 2 — TENANCY, RBAC AND AUDIT

- `tenant_id` on every row; Postgres RLS with `SET LOCAL app.tenant_id` as the first statement of every transaction (never per connection or per request), issued by one shared transaction helper; object keys laid out as `{tenant_id}/{kind}/...` by one shared key-builder; Containers get R2 temporary credentials scoped to the job's `{tenant_id}/` prefix; KMS key policies condition on the `tenant_id` encryption context.
- Role permissions matrix (v1):

| Capability                                   | owner | admin | editor | reviewer | viewer | billing |
| -------------------------------------------- | ----- | ----- | ------ | -------- | ------ | ------- |
| Manage SSO, roles, keys, deletion            | ✓     | ✓     |        |          |        |         |
| Sites, crawls, triage overrides              | ✓     | ✓     | ✓      |          |        |         |
| Submit jobs, publish back                    | ✓     | ✓     | ✓      |          |        |         |
| Resolve review items                         | ✓     | ✓     |        | ✓        |        |         |
| View inventory, documents, evidence, reports | ✓     | ✓     | ✓      | ✓        | ✓      | ✓       |
| Billing and invoices                         | ✓     |       |        |          |        | ✓       |

- Audit log writer as a shared middleware plus DB triggers for defense in depth; export monthly to an Object-Locked S3 bucket; dashboard viewer at `/settings/audit`.

## FEATURE 3 — METERING, QUOTAS AND BILLING

- `usage_meters` written by the pipeline's Evidence step (per page per stage) and by the crawler (pages fetched).
- Plan limits from `tenants.plan` with an override table; the ingest step checks remaining pages before starting a job; soft limit at 80% triggers an email.
- Stripe Billing: products and prices mirror the published price list; Checkout for self-serve Team; Invoicing for Campus/System (PO, net-30); usage-based overage reported nightly through Stripe's meter API; webhooks (`invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`) update `tenants.status`.
- `/settings/billing`: plan, usage this period, invoices, payment method, upgrade.

## FEATURE 4 — ENVIRONMENTS, DELIVERY AND SECRETS

- AWS Organizations with `dev` and `prod` member accounts (staging runs in dev); SCPs deny public S3, deny IAM users, restrict regions. Cloudflare `nonprod` and `prod` accounts with two-factor sign-in for every member and audit logs pushed to R2.
- Infrastructure as code: Alchemy in TypeScript (`infra/alchemy`, ADR-0012); each environment's state in its own DynamoDB table (`alchemy-state-pdf-accessibility-<env>`) in its own account, encrypted with a KMS key and protected from deletion; per-environment settings in `src/config.ts`; no shared state.
- GitHub Actions: OIDC provider per account (`infra/alchemy/stacks/account.ts`) and deploy and plan roles per environment (`stacks/platform.ts`), plus a Cloudflare API token per GitHub environment (ADR-0013); `infra-ci.yml` plans every stack offline on each PR and deploys by hand from `main` through the `<env>-infrastructure` environment, with required reviewers for `prod`.
- Secrets in Cloudflare Secrets Store only (engine licences, Adobe, Stripe, CRM, LTI keys, database credentials, Roles Anywhere certificates); database credentials rotated on a schedule through the provider's API.

## FEATURE 5 — RELIABILITY

- SLOs as above; metrics in Workers Analytics Engine and burn-rate alerts through Cloudflare notifications to PagerDuty; status page (Statuspage or Instatus) fed by synthetic checks.
- Capacity: Workflow page concurrency per tenant tier; Container max instances per environment; the database plan per environment.
- DR: evidence replicated to us-west-2; database backups in a second region; R2 copies in a second location; Cloudflare runs Workers and Containers across many locations, so DR is about data, not compute; quarterly game day.
- Change management: PR review required, CI gates (lint, tests, IaC scan, container scan), gradual deployments for Workers and the API Container, canary for the dashboard.

## FEATURE 6 — COMPLIANCE PROGRAM

- SOC 2 (Security, Availability, Confidentiality) with a compliance automation platform collecting evidence from Cloudflare, AWS, the database provider, GitHub and the HR system; policies (access control, change management, incident response, vendor management, data classification, business continuity) authored in `docs/policies/`.
- HECVAT Full and the security whitepaper maintained alongside.
- ACR (VPAT 2.5) for the dashboard, marketing site and evidence PDFs, updated each major release; accessibility statement page.
- FERPA: DPA template; course data minimization in the LTI tool; no model training on customer content; subprocessors list (Cloudflare, AWS, the database provider, Anthropic via Bedrock, Stripe, CRM). The data-residency statement says where Workers, Containers and R2 process and store data, after the placement check ADR-0013 calls for.
- Privacy: retention schedule, deletion procedure and certificate, cookie policy for the marketing site.

---

## API ROUTES

| Method          | Path                     | Auth              | Purpose                                                       |
| --------------- | ------------------------ | ----------------- | ------------------------------------------------------------- |
| GET/PATCH       | `/v1/tenants/me`         | `admin`           | Tenant settings (retention, compliance date, SSO enforcement) |
| POST            | `/v1/tenants/me/sso`     | `owner`/`admin`   | Configure SAML/OIDC; `POST .../test`                          |
| GET/POST/DELETE | `/v1/tenants/me/members` | `owner`/`admin`   | Memberships and roles                                         |
| GET             | `/v1/audit`              | `admin`           | Audit log query and export                                    |
| GET             | `/v1/usage`              | any member        | Usage this period by stage                                    |
| GET             | `/v1/billing/*`          | `owner`/`billing` | Plan, invoices, portal session                                |
| POST            | `/v1/tenants/me/delete`  | `owner`           | Tenant deletion with confirmation                             |

## ENVIRONMENT VARIABLES

| Var                                                              | Purpose                             | Example (placeholder)                                                      |
| ---------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------- |
| `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_REGION`    | Identity (platform stack outputs)   | pool id, client id, region                                                 |
| `COGNITO_JWKS_URL`                                               | JWT validation                      | `https://cognito-idp.us-east-1.amazonaws.com/<pool>/.well-known/jwks.json` |
| `DATABASE_URL`                                                   | PostgreSQL (from Secrets Store)     | `postgresql://...`                                                         |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                     | Billing (Secrets Store)             | `sk_live_...` placeholder                                                  |
| `STRIPE_PRICE_TEAM`, `STRIPE_PRICE_CAMPUS`, `STRIPE_METER_PAGES` | Price and meter ids                 | `price_...`, `mtr_...`                                                     |
| `AUDIT_EXPORT_BUCKET`                                            | Monthly audit exports               | bucket name                                                                |
| `TENANT_KMS_KEY_ALIAS_PREFIX`                                    | Tier/tenant keys                    | `alias/mpa-tenant-`                                                        |
| `STATUS_PAGE_API_KEY`                                            | Status page updates (Secrets Store) | placeholder                                                                |

## TESTING STRATEGY

- **Tenant isolation suite:** parametrized tests over every route with two tenants; object-level checks on signed URLs; RLS policy presence check in migrations.
- **Auth:** JWKS validation, token expiry, role matrix tests, SSO login flow e2e against a SAML test IdP (SimpleSAMLphp in Docker) and an Entra ID test tenant.
- **Billing:** Stripe test clocks for upgrade, downgrade, overage, failed payment, cancellation; invoice/meter reconciliation test.
- **Reliability:** load test to 2× expected peak; chaos test killing Containers mid-page; quarterly restore drill with timing recorded.
- **Compliance:** automated evidence collection; CI gates for IaC and container scanning; annual pen test remediation tracked.

## MILESTONES / ROLLOUT PLAN

| Slice                                      | Scope                                                                                                         | Value delivered alone             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| E1 — Data consolidation                    | Postgres schema, RLS, pipeline tables; Mongo and dual-write removed (nothing deployed, so nothing to migrate) | One database to reason about      |
| E2 — Identity (after ADR-0007 is accepted) | Cognito everywhere, SAML/OIDC per tenant, RS256 in the API, BetterAuth removed, role matrix                   | Campus SSO works                  |
| E3 — Audit + metering + quotas             | audit_log, usage_meters, plan enforcement                                                                     | Trust and invoiceable usage       |
| E4 — Billing                               | Stripe products, checkout, invoicing, overage meters, `/settings/billing`                                     | Revenue                           |
| E5 — Environments + reliability            | Two accounts (staging in dev), backends, SLOs, alarms, DR replication, status page                            | Operable and sellable with an SLA |
| E6 — Compliance                            | Policies, SOC 2 Type I, HECVAT, ACR, DPA                                                                      | Procurement can say yes           |

## OPEN QUESTIONS

1. **Compliance automation vendor** (Vanta, Drata, Secureframe): choose by cost and Cloudflare, AWS and GitHub integrations before E6.
2. **Status page vendor** and whether to expose per-tenant status.
3. **Second region** for data residency (Canada: ca-central-1?) and its timing (S7).
4. **Do System-tier dedicated deployments run our Alchemy stacks in the customer's AWS and Cloudflare accounts or ours?** Ours is simpler to operate; theirs may be required by some state policies. Decide when the first System deal asks.

## RISKS

- **Migration off MongoDB while shipping features.** Mitigation: E1 first, feature flags on the persistence layer, one-way migration scripts with verification counts.
- **Cognito SAML quirks with InCommon metadata aggregates.** Mitigation: per-tenant metadata upload rather than the aggregate; test with two campuses early.
- **SOC 2 timeline slips.** Mitigation: start evidence collection in E3; Type I is a snapshot and can be scheduled once controls exist.

---

## SOURCES & RELATED DOCS

- `docs/PLATFORM-PRD.md` — parent
- `docs/adr/0006-aurora-postgresql-system-of-record.md`, `0007-cognito-identity-with-federation.md`, `0008-pooled-multitenancy-with-tenant-keys.md`, `0010-multi-account-environments.md`
- `docs/ENTERPRISE-READINESS-SPECS.md`, `docs/AWS-DEPLOYMENT-SPECS.md` — execution specs
- `.planning/codebase/CONCERNS.md` — known security debt this PRD retires
