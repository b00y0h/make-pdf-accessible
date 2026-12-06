# ADR-0013: Hybrid hosting: Cloudflare for compute, orchestration, storage and web; a serverless AWS slice for keys, models and locked evidence

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** Founder (product and engineering)
- **Scope:** Where every part of the platform runs: web apps, API, pipeline orchestration and compute, object storage, database, events, secrets, keys, models, evidence retention; the account layout and deploy credentials
- **Related:** ADR-0001, ADR-0002, ADR-0003, ADR-0004, ADR-0006, ADR-0007, ADR-0008, ADR-0009, ADR-0010, ADR-0011, ADR-0012 (each amended by this ADR), `docs/AWS-DEPLOYMENT-SPECS.md` Spec 11

## Context

ADRs 0002 to 0011 assume AWS for everything: Step Functions with Lambda and Fargate, Aurora with the Data API, DynamoDB, S3 with IAM ABAC, CloudFront, a VPC with NAT gateways, Secrets Manager, KMS and Bedrock. Very little of it is built. The pipeline core (`services/pipeline`) has no cloud code; the legacy services call S3, SQS, DynamoDB, Textract and Bedrock through boto3, and most of those calls are already scheduled for removal (Pipeline Spec 9). Nothing is deployed in AWS except the GitHub OIDC provider, the dev marketing preview and the infrastructure state tables.

The owner wants to avoid cloud costs while building and to use the right technology for each part. On AWS as designed, the floor before any traffic is the NAT gateway (about $35 a month each, more with interface endpoints and per-AZ NAT in prod), and the local emulator only stubs Bedrock and Textract. A review of Cloudflare's current platform (December 2026) found:

- **Containers** have been generally available since April 2026: up to 4 vCPU, 12 GiB memory and 20 GB disk per instance by default, billed per 10 ms of active time, with 25 GiB-hours of memory and 375 vCPU-minutes a month included in the $5 Workers Paid plan. PDFix SDK ships Linux x86_64 builds and veraPDF is Java; both fit.
- **Workflows** run durable, retried steps: on the paid plan up to 25,000 steps per instance, 50,000 concurrent instances, unlimited wall-clock time per step, and 1 MiB per step result.
- **R2** is S3-compatible with no egress fees. It supports SSE-C (customer-provided keys), bucket lock rules by prefix, and temporary credentials scoped to key prefixes.
- **Hyperdrive** pools and caches connections from Workers to any PostgreSQL. PlanetScale Postgres can be created and billed through Cloudflare (June 2026).
- **AI Gateway** fronts Amazon Bedrock and Anthropic, with request metadata logging that can omit payloads (`cf-aig-collect-log-payload: false`).
- Alchemy's Cloudflare provider (`@alchemy.run/cloudflare`) is published at the same version as the AWS provider and covers Workers, Containers, Workflows, R2 (including lock rules), Queues, Hyperdrive, Secrets Store, Tunnel and VPC services.

Four things have no good Cloudflare equivalent: compliance-mode WORM retention (an account administrator can remove an R2 lock rule, so R2 locks behave like S3 governance mode), hardware-backed non-exportable signing and wrapping keys (KMS), Claude on Bedrock with US inference profiles, and federation for customers' campus identity providers (Cognito is the candidate in ADR-0007, still on hold). Textract has no equivalent either, but open-source OCR in a container replaces it.

Constraints: ADR-0004's immutability claim must not weaken; ADR-0008's four isolation layers must each still exist; Bedrock remains the only model path (ADR-0011); a small team; no idle cost while building.

## Decision

We will run the platform on Cloudflare and keep a small, serverless-only AWS slice per AWS account for what Cloudflare cannot do well. Neither side has a VPC, a NAT gateway or an always-on server.

### On Cloudflare

| Part                          | Runs on                                                                                                                                                                                                                                             | Replaces                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Marketing site                | Workers static assets serving the `apps/marketing` static export                                                                                                                                                                                    | S3 and CloudFront (ADR-0009)                   |
| Dashboard                     | A Worker built with the OpenNext Cloudflare adapter                                                                                                                                                                                                 | Not yet hosted                                 |
| Public edge (`api.`, `a11y.`) | A TypeScript Worker: routing, rate limits, token and API-key checks, the Accessible Link resolver, streaming downloads from R2                                                                                                                      | API Gateway, CloudFront behaviours             |
| API (FastAPI, Python)         | A Cloudflare Container behind the edge Worker, connecting to Postgres over TLS with an ordinary connection pool; one instance kept warm in prod                                                                                                     | API Lambda through Mangum                      |
| Orchestration                 | One Cloudflare Workflow (`remediate`, TypeScript) per job, started by the API after ingest; page work runs as parallel steps in batches sized by the tenant's `plan_limits.page_concurrency`, each step calling a Container; page state in Postgres | Step Functions with Distributed Map (ADR-0002) |
| Heavy and Python steps        | Containers: `engine-pdfix`, `validator-verapdf`, `validator-html`, `ocr` (OCRmyPDF and Tesseract), and one `pipeline` image with the Python step entrypoints (split, merge, describe, QA, exports, evidence)                                        | Fargate tasks and Python Lambdas, Textract     |
| Events                        | Queues: a `job-events` queue whose consumer Worker writes `job_events`, sends webhooks and notifications                                                                                                                                            | EventBridge bus, SQS, SNS                      |
| Object storage                | R2 buckets `incoming`, `originals`, `artifacts` and `pages` (lifecycle-expired), keyed `{tenant_id}/{kind}/...` as before                                                                                                                           | S3 (except evidence)                           |
| Secrets                       | Secrets Store and Worker secrets; Containers receive secrets as environment variables from their Worker                                                                                                                                             | Secrets Manager                                |
| Logs and metrics              | Workers Logs and Observability; Logpush to R2 for retention                                                                                                                                                                                         | CloudWatch                                     |

### Database

The system of record is a managed PostgreSQL service (PostgreSQL 16 or later) outside both clouds' compute: Workers reach it through Hyperdrive, Containers over TLS with a pool. The provider is Neon (chosen 6 December 2026, over PlanetScale Postgres), in AWS `us-east-1`: one Neon project per Cloudflare account (`nonprod` with a branch each for dev and staging, `prod` with its own), Hyperdrive on the direct (unpooled) endpoint because Hyperdrive pools itself, Containers on Neon's pooled endpoint, migrations on the direct endpoint. ADR-0006's data model, RLS with `SET LOCAL` per transaction and the `app_rw` role stay. The Aurora Data API goes away. The DynamoDB tables (`page_tasks`, `artifact_index`, `idempotency`, `crawl_frontier`) become Postgres tables. A Durable Object is used only where a measured hot spot needs one.

### The AWS slice

Each AWS account (ADR-0010) keeps only pay-per-use services:

- **KMS:** the asymmetric evidence-signing key, the tier keys (`team`, `campus`) and a dedicated key per System tenant (ADR-0008).
- **S3 evidence bucket with Object Lock:** compliance mode in prod, governance mode in dev and staging, retention per tenant as ADR-0004 says. With the audit-export bucket, it is the only S3 storage that holds customer data. Evidence downloads are served through the API with short-lived presigned URLs; the volume is small, so S3 egress is negligible.
- **Bedrock:** Claude models through US inference profiles and the Guardrail (ADR-0011).
- **SES** for transactional e-mail (reports, notifications), with its DKIM records in the Cloudflare zone.
- **IAM Roles Anywhere:** a trust anchor on our own CA certificate, with one profile and role per workload. Cloudflare Workers and Containers get short-lived AWS credentials from it; there are no IAM users and no long-lived AWS keys. Containers use AWS's signing helper as a `credential_process`; Workers use a small shared TypeScript helper that signs `CreateSession` with WebCrypto.
- **Cognito,** if ADR-0007 is accepted as written. It needs no VPC and works from Workers.
- **CloudTrail, the GitHub OIDC provider and the Alchemy state tables** (ADR-0012).

The VPC, subnets, NAT gateways, interface endpoints, Aurora, ECS, ECR, Step Functions, EventBridge, SQS, SNS, Secrets Manager, CloudFront and the platform S3 buckets are not built. Lambda is used only for Cognito triggers, if ADR-0007 keeps any. Besides evidence, the monthly audit exports (Enterprise Spec 4) also go to an Object-Locked S3 bucket, for the same reason.

### Tenant isolation (ADR-0008) on the new split

1. **Database:** unchanged, RLS per transaction.
2. **Storage prefixes:** the one shared key-builder stays. Containers that touch tenant data never get bucket-wide credentials: the Workflow mints R2 temporary credentials scoped to `{tenant_id}/` prefixes for each job, with the shortest TTL that covers the step. Workers with bucket bindings go through the key-builder only, and a test fails on any R2 call that builds a key by hand. This replaces IAM ABAC session tags.
3. **Keys:** objects outside `incoming` are written with SSE-C. The key is a per-object data key from KMS `GenerateDataKey` under the tenant's tier key (or System key) with `tenant_id` in the encryption context; the wrapped data key is stored with the object's database row. `incoming` uses R2's own at-rest encryption, because browsers upload there directly; ingest rewrites the file into `originals` with SSE-C.
4. **Quotas and concurrency:** unchanged, enforced from `plan_limits`; per-page concurrency is the Workflow's batch size.

### Accounts and deploys

Cloudflare has two accounts mirroring ADR-0010: `nonprod` (dev and staging, separated by name prefix and by their own API tokens) and `prod`. Alchemy manages Cloudflare and AWS resources in the same stacks (ADR-0012), with state staying in each AWS account's state table. GitHub Actions deploys to AWS through OIDC as today. Cloudflare has no OIDC federation for its API, so each GitHub environment holds a Cloudflare API token scoped to its account and the resources it deploys; tokens are rotated every 90 days and are the only long-lived deploy credentials.

### Local development

`alchemy dev` runs the Cloudflare side locally on the real Workers runtime (Workers, R2, Queues, Workflows, Hyperdrive to a local Postgres, Containers through Docker). The AWS slice is called for real in the dev account, whose idle cost is a few dollars a month for KMS keys, or stubbed in unit tests.

## Alternatives Considered

- **Stay all-AWS (ADRs as ratified).** The strongest single-vendor compliance story and the deepest SOC 2 tooling. It carries a NAT floor and VPC complexity while building, Fargate start latency on small jobs, and a local emulator that stubs the AI and OCR services. Most of the cost problem could be fixed on AWS (public-subnet Fargate, no NAT, Aurora scale-to-zero), but the egress, local-runtime and simplicity gains would not.
- **All-Cloudflare.** No AWS at all: R2 locks for evidence, keys in Secrets Store, Claude through Anthropic's API via AI Gateway. Rejected: R2 locks can be removed by an administrator, so ADR-0004's immutability claim would weaken; keys would be exportable; and it would add Anthropic as a subprocessor, which ADR-0011 avoided.
- **Cloudflare at the edge only (CDN, WAF and DNS in front of AWS).** Keeps every AWS cost and adds a vendor.
- **Fly.io, Render or Railway for containers.** Simple container hosting, but no durable workflow engine, no zero-egress object store and no IaC coverage in Alchemy.
- **D1 as the system of record.** SQLite has no row-level security; ADR-0008's first layer would become application checks.

## Consequences

**Positive**

- No idle infrastructure: while building, the platform costs the $5 Workers plan, the database's free or entry tier, and a few dollars of KMS keys.
- No egress fees on originals and artifacts; no NAT data-processing charges.
- The Cloudflare side runs locally on its real runtime, so most of the pipeline can be built and tested without deploying.
- Containers start in seconds rather than Fargate's tens of seconds, which helps single-page on-demand jobs.
- Evidence immutability, signing keys and model access keep AWS's guarantees.

**Negative / Trade-offs**

- Two clouds and a database vendor: three subprocessors on the HECVAT and DPA, two consoles, two sets of credentials, and SOC 2 evidence collected from both. Compliance automation tools cover AWS more deeply than Cloudflare.
- Cloudflare API tokens are long-lived secrets in GitHub environments, an exception to ADR-0010's "no long-lived credentials".
- Data residency needs care: Cloudflare runs Workers and Containers in many locations. Before the HECVAT residency answer is written, we confirm which placement controls keep processing in the US (R2 jurisdictions and location hints, Container placement) and state the answer precisely.
- Workflows has no built-in Map state; per-page fan-out, retries per page and per-tier concurrency are our code. The 25,000-step and 1 MiB step-result limits bound the design: steps pass R2 keys, never bytes, and very large documents are processed as page ranges.
- Each SSE-C read needs the unwrapped data key, which means a KMS `Decrypt` call (cached in memory for the life of a job or request only).
- Roles Anywhere adds a CA certificate to manage and rotate, and a credential helper in two languages.
- Containers and Workflows are younger products than Fargate and Step Functions; their limits and prices change faster.

**Neutral / Follow-ups**

- Spikes before the pipeline specs build on them: PDFix activation in a short-lived Cloudflare Container; a Workflow with 500 parallel page steps against the fake engine; Roles Anywhere from a Worker and a Container; the `AnthropicBedrock` client through AI Gateway (if it cannot sign through the gateway, calls go to bedrock-runtime directly and metering stays ours).
- Move the `makepdfaccessible.com` DNS zone from DNSimple to Cloudflare (owner action), because Workers custom domains need the zone on Cloudflare. The registrar can stay.
- Remove the account stack's VPC and NAT, and retire the CloudFront marketing preview once the Workers site is live (`docs/AWS-DEPLOYMENT-SPECS.md` Spec 11).
- Add Cloudflare and the chosen database vendor to the subprocessor list, the security whitepaper and the HECVAT.
- A System-tier customer who wants a dedicated deployment gets a dedicated Cloudflare account and AWS account from the same stacks.
- Revisit if Cloudflare offers compliance-mode bucket locks or hardware-backed keys; the AWS slice could then shrink to Bedrock.

## Amendments

- 2026-12-06: The database provider is Neon. PlanetScale Postgres was the default candidate; the owner chose Neon. The connection layout is in the Database section and Enterprise Spec 1.
