# ADR-0002: Page-parallel orchestration on Cloudflare Workflows with Containers

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10; amended 2026-12-06: ingest runs before the state machine; amended 2026-12-06: Cloudflare Workflows and Containers replace Step Functions, Lambda and Fargate, ADR-0013)
- **Deciders:** Founder (product and engineering)
- **Scope:** Remediation pipeline compute and orchestration
- **Related:** `docs/REMEDIATION-PIPELINE-PRD.md`, `docs/REMEDIATION-PIPELINE-SPECS.md` (Specs 2 to 5, 9), ADR-0001, ADR-0003, ADR-0008, ADR-0013

## Context

The current system has two pipelines: a Celery worker that processes whole documents in one task, and a seven-state Step Functions workflow of mostly mock Lambdas. Whole-document processing means a 300-page scan is one long task, one failure loses everything, and latency is minutes to hours. Tagging engines are CPU-bound native code that does not fit well inside Lambda size and time limits. ITHAKA's pipeline splits documents into pages, fans out with Step Functions, and merges; the ASU/AWS solution does the same with Fargate for the engine and Lambda for split and merge.

Constraints: p95 upload-to-evidence under 10 minutes for 50 pages; 1,000 concurrent page tasks per region; per-tenant fairness; a two-engineer team that cannot operate a Kubernetes cluster.

## Decision

We will orchestrate every job with one Cloudflare Workflow instance (`remediate`, ADR-0013). Ingest (hashing, checks and the cache lookup) runs in the API before the instance is created, so a cache hit returns without starting one (ADR-0001). The Workflow starts with a split step, then fans out over pages (OCR when needed, tag, describe) as parallel steps in batches whose size is the tenant's `plan_limits.page_concurrency`, then runs merge, validate, semantic QA, exports, evidence and notify. Every step that needs Python, a PDF engine or a validator calls a Cloudflare Container (`pipeline`, `engine-pdfix`, `validator-verapdf`, `validator-html`, `ocr`); the Workflow itself is TypeScript and only coordinates. Steps pass R2 keys and small JSON, never file bytes, because a step result is capped at 1 MiB. A page that exhausts its retries is recorded as failed in `page_tasks` and the job continues to `partial`. The Celery worker and Redis broker are retired.

## Alternatives Considered

- **Keep Celery on ECS with our own fan-out** — We would re-implement retries, concurrency limits, timeouts and a job timeline that Step Functions provides; harder to observe.
- **Amazon MWAA (Airflow) or AWS Batch** — Good for scheduled batch, poor fit for low-latency on-demand jobs and per-page fan-out with fine-grained retries.
- **Everything on Lambda** — Engine SDKs and veraPDF need more CPU, memory and time than Lambda's limits comfortably allow; container images on Lambda still cap at 15 minutes.
- **Kubernetes (EKS) with Argo Workflows** — More control, but an operational burden the team cannot carry before 2027.
- **Step Functions Distributed Map with Lambda and Fargate (this ADR's decision until 2026-12-06)** — A native Map state, per-item retries and execution history, but it needs Fargate in a VPC with NAT, Fargate tasks start in tens of seconds, and the local emulator cannot run the engines. Replaced by ADR-0013.

## Consequences

**Positive**

- Page-level retries and isolation; documents finish `partial` instead of failing outright.
- Each Workflow step's start, end, retries and output are recorded, which feeds the evidence pack's timeline; cost per stage is measurable from Container active time.
- Containers start in seconds, so small on-demand jobs are not dominated by task start-up; the whole pipeline runs locally under `alchemy dev`.

**Negative / Trade-offs**

- Workflows has no Map state: batching, per-page retry accounting and per-tier concurrency are our code, and need their own tests.
- A Workflow instance holds at most 25,000 steps (about three per page, so roughly 8,000 pages); larger documents are split into page ranges.
- Cross-page structures (tables spanning pages) require the engine's merge to be good, or a page-range unit.

**Neutral / Follow-ups**

- Measure PDFix merge fidelity on the eval set before committing to single-page units.
- Per-tier page concurrency lives in `plan_limits.page_concurrency`; infrastructure defaults go in `infra/alchemy/src/config.ts` (ADR-0012).
- Spike before Pipeline Spec 5: a Workflow fanning out 500 page steps against the fake engine container, measuring wall time, retries and cost.
- Cloudflare's default account limits (15,000 concurrent container vCPU, 50,000 concurrent Workflow instances) are far above our needs; PDFix licence terms, not the platform, cap engine parallelism.

## Amendments

- 2026-12-06: Ingest moved out of the state machine to run before `StartExecution`, because only that satisfies ADR-0001's requirement that a cache hit returns without running the pipeline. The Map's concurrency is read per job from the tenant's plan limits through `MaxConcurrencyPath`.
- 2026-12-06 (ADR-0013): Cloudflare Workflows replaces Step Functions, Cloudflare Containers replace Lambda and Fargate, and per-tier concurrency moves from `MaxConcurrencyPath` to the Workflow's batch size. The title was "Page-parallel orchestration on Step Functions Distributed Map with Lambda and Fargate". The service-quota follow-up for Lambda concurrency and Fargate vCPU no longer applies.
