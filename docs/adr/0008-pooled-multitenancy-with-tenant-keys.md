# ADR-0008: Pooled multi-tenancy with row-level security, tenant-prefixed storage and tenant-scoped KMS keys; dedicated accounts only as a System-tier option

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10 with tenant context set per transaction; amended 2026-12-06: key layout, session-tag mechanism and keys per tier; amended 2026-12-06: R2 prefix-scoped credentials and SSE-C envelope keys replace ABAC and SSE-KMS on S3)
- **Deciders:** Founder (product and engineering)
- **Scope:** Tenant isolation across database, storage, compute and keys
- **Related:** `docs/ENTERPRISE-READINESS-PRD.md`, `docs/ENTERPRISE-READINESS-SPECS.md` (Specs 1 and 4), `docs/REMEDIATION-PIPELINE-SPECS.md`, ADR-0001, ADR-0006, ADR-0007, ADR-0010, ADR-0013

## Context

Today tenancy is an optional `org_id` on users and documents, not a `tenant_id`, with no enforcement in storage or keys; the gap report lists missing data-isolation enforcement as a risk. Buyers ask how their data is separated from other institutions' data, whether keys are theirs, and sometimes whether the deployment can live in their own AWS account. Full isolation per tenant (stack per customer) is expensive to operate for a small team and slows releases; a pool with no enforcement is unsellable.

## Decision

We will run one pooled platform per environment with isolation enforced at four layers: (1) Postgres row-level security keyed on `tenant_id`, set per transaction (`SET LOCAL` or `set_config(..., true)`) and never per connection, so a pooled connection cannot carry one tenant's context into another's request, with an application role that cannot bypass it; (2) object keys laid out as `{tenant_id}/{kind}/...` in every R2 bucket and the S3 evidence bucket, built by one shared key-builder; Containers that touch tenant data get only R2 temporary credentials scoped to the job's `{tenant_id}/` prefix, minted per job by the orchestrating Workflow with the shortest TTL that covers the step, and Workers with bucket bindings reach R2 only through the key-builder; (3) envelope encryption with KMS: objects outside `incoming` are written to R2 with SSE-C using a per-object data key from KMS `GenerateDataKey` with `tenant_id` in the encryption context, under one key per tier (one for Team, one for Campus) or a dedicated key per tenant for System, `tenants.kms_key_arn` selecting the key, and the wrapped data key stored with the object's row; evidence objects use SSE-KMS with the same key and context; (4) per-tenant quotas and concurrency limits. A System-tier customer may buy a dedicated deployment (a Cloudflare account and an AWS account) from the same Alchemy stacks, operated by us.

## Alternatives Considered

- **Silo per tenant (stack per customer)** — Strongest isolation, but N stacks to upgrade and monitor; impossible before 2027 with the team size.
- **Pool with application-level checks only** — Cheapest, but a single missed `WHERE tenant_id` leaks data; RLS and prefix-scoped credentials make the failure mode a denied request instead.
- **IAM ABAC with `tenant_id` session tags on S3 prefixes (this ADR's layer 2 until 2026-12-06)** — Strong, but it needs the tenant data in S3 and the compute in AWS; ADR-0013 moved both to Cloudflare, where prefix-scoped temporary credentials give the same guarantee to Containers.
- **Bridge model with a database per tenant** — Moderate isolation, but schema migrations across hundreds of databases and no faceted cross-tenant operations for us.

## Consequences

**Positive**

- Defense in depth that a security review can verify; cost stays pooled; a credible answer for procurement with a dedicated-account escape hatch.

**Negative / Trade-offs**

- RLS adds complexity to migrations and background jobs (each must set the tenant context).
- Workers with R2 bindings have bucket-wide access, so for them layer 2 rests on the key-builder and its tests, not on a credential boundary. Keep tenant-data access in Containers or behind the key-builder.
- SSE-C means every read of an original or artifact needs its unwrapped data key: one KMS `Decrypt` per object, cached in memory only for the life of a job or request. Browsers cannot upload with SSE-C, so `incoming` relies on R2's own at-rest encryption until ingest rewrites the file.
- Dedicated KMS keys per System tenant cost about $1 per month each plus request charges and need rotation management.

**Neutral / Follow-ups**

- A CI check must fail when a new tenant-scoped table lacks an RLS policy.
- Write the dedicated-account runbook when the first System customer requires it.
- Until ADR-0007 is accepted, the API resolves the tenant from memberships and API keys, so RLS does not wait on identity.

## Amendments

- 2026-12-06: Fixed the S3 key layout (`{tenant_id}/{kind}/...`, kinds `incoming`, `originals`, `artifacts`, `evidence`, `pages`) and the session-tag mechanism (role chaining with `sts:TagSession`), which `ecs.tf` and `iam.tf` cannot be written without; stated that Team and Campus each have their own tier key. The Context now describes today's optional `org_id`.
- 2026-12-06 (ADR-0013): Layer 2 now uses R2 temporary credentials scoped to the tenant prefix instead of IAM ABAC session tags (role chaining with `sts:TagSession` no longer applies), and layer 3 uses SSE-C with per-object data keys from the tier or tenant KMS key instead of SSE-KMS on S3. The evidence bucket stays in S3 with SSE-KMS. The dedicated-deployment option now means a Cloudflare account and an AWS account.
- 2026-12-09 (as built, migration 0023): layer 3 uses one data key per object prefix rather than per object: an original, the artifacts of one document and recipe (which jobs share as a cache), or one job's working pages. The wrapped key is stored in `object_keys`, keyed by tenant and prefix, not on each object's row. Free, Starter and Team share the `team` tier key; Campus and System use `campus` unless `tenants.kms_key_arn` names a tenant's own key. The pipeline Container calls KMS (the Worker cannot sign for Roles Anywhere), and the Worker keeps plaintext keys in memory for five minutes. Deleting a document also deletes its keys (crypto-shredding), and keys for working pages expire a day after R2 expires the pages. Writes are encrypted only where `R2_SSEC=1`; reads handle both, so a deploy can turn encryption on without breaking jobs already running.
- 2026-12-17 (as built): a System tenant's own key is `<dataKeyAliasPrefix>tenant-<tenant id>`, created by the platform stack for each id in `systemTenantKeys`, with a key policy that denies data use unless the encryption context's `tenant_id` is that tenant. A platform operator points `tenants.kms_key_arn` at it with `PUT /v1/admin/tenants/:id/data-key` (and back to the tier key with `DELETE`); objects already written keep opening with the key that wrapped them.
