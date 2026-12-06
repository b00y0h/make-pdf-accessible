# ADR-0006: Managed PostgreSQL as system of record, pipeline state included; retire MongoDB, DocumentDB and OpenSearch Serverless

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10 with Lambda access through the Data API; amended 2026-12-06: the API is a Lambda function and uses the Data API; amended 2026-12-06: managed Postgres through Hyperdrive replaces Aurora and DynamoDB)
- **Deciders:** Founder (product and engineering)
- **Scope:** Persistence layer for API, dashboard, pipeline and inventory
- **Related:** `docs/ENTERPRISE-READINESS-PRD.md`, `docs/ENTERPRISE-READINESS-SPECS.md` (Specs 1, 2 and 4), `docs/INVENTORY-TRIAGE-PRD.md`, ADR-0008, ADR-0013

## Context

The platform uses MongoDB in development (`services/shared/mongo/`), provisions DocumentDB (`infra/terraform/documentdb.tf`, plus a Lambda layer for its TLS client) and DynamoDB tables (`dynamodb.tf`) in AWS, keeps a dual-write persistence manager (`services/shared/persistence.py`) to keep two stores in sync, runs PostgreSQL for BetterAuth and the dashboard's Prisma client, and provisions OpenSearch Serverless for embeddings that no marketed feature uses. Four stores for one product multiplies operational cost (DocumentDB alone is two `db.r5.large` instances in the example tfvars), complicates tenant isolation and audit, and makes analytical queries (inventory facets, triage totals, usage roll-ups, evidence reports) awkward in a document store.

Constraints: strong tenant isolation with row-level security; relational reporting; high-write, low-latency page task state; small team.

## Decision

We will use a managed PostgreSQL service (PostgreSQL 16 or later) as the system of record for tenants, users, sites, inventory, documents, jobs, artifacts, triage decisions, review items, evidence pack manifests, publications, usage meters, audit log and billing, with row-level security keyed on `tenant_id` and `pgvector` available if semantic exports need embeddings later. The high-write pipeline state (`page_tasks`, `artifact_index`, `crawl_frontier`, idempotency) lives in the same database as ordinary tables; a Durable Object is used only where a measured hot spot needs one. MongoDB, DocumentDB, the dual-write layer, the DocumentDB Lambda layers and OpenSearch Serverless are removed. Nothing has been deployed, so the cutover is a code change with no production data to migrate. The service runs outside both clouds' compute (ADR-0013): Workers reach it through Hyperdrive, and Containers, including the API, use an ordinary connection pool over TLS. The provider is Neon in AWS `us-east-1` (chosen 6 December 2026); Enterprise Spec 1 records the connection layout and the roles. Tenant context is set per transaction (ADR-0008), which is safe behind Hyperdrive's and the pool's connection reuse.

## Alternatives Considered

- **DocumentDB as the single store** — Weak relational reporting and RLS story, expensive at rest, and the JSON schemas in `packages/schemas/mongo` are already relational in shape.
- **DynamoDB only (single-table design)** — Excellent for pipeline state, poor for the faceted, ad-hoc reporting that inventory and evidence dashboards need without duplicating data into another store.
- **Keep all four with dual writes** — The current state; consistency bugs and cost with no benefit.
- **Managed MongoDB (Atlas)** — Adds a vendor and leaves the reporting and RLS gaps.
- **Aurora PostgreSQL Serverless v2 with the Data API, DynamoDB for pipeline state (this ADR's decision until 2026-12-06)** — AWS-native, but it needs a VPC and, for long-running tasks, NAT; replaced when ADR-0013 moved compute to Cloudflare.
- **Cloudflare D1** — SQLite with no row-level security; ADR-0008's first layer would become application checks.

## Consequences

**Positive**

- One schema, migrations in CI, RLS enforced by the database, ordinary SQL reporting, low run cost (both candidates scale to zero or near it in dev).
- Simpler compliance story (one system of record to back up, encrypt and audit).

**Negative / Trade-offs**

- A rewrite while shipping features; the dashboard's Mongo client code and `packages/schemas/mongo` are rewritten.
- The database vendor is a third subprocessor beside Cloudflare and AWS, and every query crosses the public internet over TLS; place the database in the US region nearest to where Containers run and measure latency.
- Pipeline state in Postgres means more write load on the system of record than DynamoDB would have taken; batch `page_tasks` updates per step.

**Neutral / Follow-ups**

- Lambda connection management used the Aurora Data API (decided 2026-10-10); ADR-0013 removes Lambda and Aurora, so Hyperdrive and ordinary pools replace it.
- Choose the provider in Enterprise Spec 1 and record it here.

## Amendments

- 2026-12-06: The Decision said the API uses a connection pool as a long-running service. The API is deployed on Lambda through Mangum, so it uses the Data API like every other Lambda function; a shared helper issues `SET LOCAL app.tenant_id` as the first statement of every transaction. Connection pools apply only to Fargate tasks.
- 2026-12-06 (ADR-0013): Aurora Serverless v2 with the Data API is replaced by a managed PostgreSQL service reached through Hyperdrive from Workers and a pool from Containers, and the DynamoDB pipeline tables become Postgres tables. The title was "Aurora PostgreSQL as system of record with DynamoDB for pipeline state; retire MongoDB, DocumentDB and OpenSearch Serverless". The data model, RLS and per-transaction tenant context are unchanged.
- 2026-12-06: The provider is Neon (PlanetScale Postgres was the default candidate). The application role `app_rw` is created with SQL, not in the Neon console: console roles join `neon_superuser`, which has `BYPASSRLS`, and would defeat row-level security.
