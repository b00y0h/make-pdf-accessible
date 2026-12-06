# Documentation index

## Plan and strategy

| Document                                                                                         | Purpose                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`business/BUSINESS-PLAN.md`](business/BUSINESS-PLAN.md)                                         | Business plan: market, positioning, pricing, go-to-market, unit economics, financial model, team, risks, milestones                                                                          |
| [`research/higher-ed-market-research-2026-09.md`](research/higher-ed-market-research-2026-09.md) | Market and regulatory research (ADA Title II, Section 504, state law), demand evidence, competitors, code audit                                                                              |
| [`research/ithaka-pipeline-analysis.md`](research/ithaka-pipeline-analysis.md)                   | Analysis of ITHAKA's on-demand PDF remediation pipeline on AWS: what to adopt, where to go further                                                                                           |
| [`research/pdfix-licensing-2026-10.md`](research/pdfix-licensing-2026-10.md)                     | PDFix SDK licensing for a multi-tenant SaaS: public terms and prices, questions to ask, contacts, draft email                                                                                |
| [`research/identity-options-2026-10.md`](research/identity-options-2026-10.md)                   | B2B identity for customers of every size: Cognito vs WorkOS, Auth0, Clerk and others; recommendation for ADR-0007                                                                            |
| [`ADR-COMPLETION-PLAN.md`](ADR-COMPLETION-PLAN.md)                                               | What remains to implement ADR-0001 to ADR-0013 (audit of 2026-10-11, updated for ADR-0013 on 2026-12-06): status per decision, decisions to take, owner actions, build order, in-flight work |
| [`LEGAL-REVIEW.md`](LEGAL-REVIEW.md)                                                             | Questions to take to counsel: each item's ask, why it matters, the milestone it gates and its status                                                                                         |

## Product requirement documents (PRDs)

| Document                                                     | Scope                                                                                                                                        |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [`PLATFORM-PRD.md`](PLATFORM-PRD.md)                         | Umbrella: the six-stage loop (Inventory, Triage, Remediate or Convert, Publish, Prove, Maintain), locked decisions, success criteria, slices |
| [`REMEDIATION-PIPELINE-PRD.md`](REMEDIATION-PIPELINE-PRD.md) | Page-parallel, engine-pluggable, validated pipeline with evidence packs, review workbench and the Accessible Link                            |
| [`INVENTORY-TRIAGE-PRD.md`](INVENTORY-TRIAGE-PRD.md)         | Crawler, connectors, imports, rule-based triage, plan exports, maintenance, free website report                                              |
| [`INTEGRATIONS-PRD.md`](INTEGRATIONS-PRD.md)                 | WordPress and Drupal publish-back, LTI 1.3, public API and webhooks, Accessible Link                                                         |
| [`ENTERPRISE-READINESS-PRD.md`](ENTERPRISE-READINESS-PRD.md) | Identity (Cognito with SAML/OIDC), tenancy and RBAC, audit, metering and billing, SLOs and DR, compliance program                            |
| [`MARKETING-SITE-PRD.md`](MARKETING-SITE-PRD.md)             | The public site at makepdfaccessible.com: information architecture, lead capture, trust center, accessibility and performance gates, hosting |

## Architecture decision records

See [`adr/README.md`](adr/README.md) for the index (ADR-0001 to ADR-0013; all accepted except ADR-0007, on hold; ADR-0013 moves hosting to Cloudflare with a serverless AWS slice).

## Execution specs (ordered, file-level implementation plans)

| Document                                                         | Implements                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`AWS-DEPLOYMENT-SPECS.md`](AWS-DEPLOYMENT-SPECS.md)             | Remote state per environment, static-site module, marketing site app and deploy workflow, multi-account guardrails, the move to Alchemy (Spec 10), hybrid Cloudflare and AWS hosting (Spec 11) |
| [`REMEDIATION-PIPELINE-SPECS.md`](REMEDIATION-PIPELINE-SPECS.md) | Removing mocks, engine adapter, PDFix and veraPDF containers, evidence packs, Workflow page fan-out, alt text and QA, Accessible Link, HTML profile, worker retirement                         |
| [`INVENTORY-TRIAGE-SPECS.md`](INVENTORY-TRIAGE-SPECS.md)         | Inventory schema and API, crawler, rules engine, dashboard views, connectors and imports, schedules, free report                                                                               |
| [`ENTERPRISE-READINESS-SPECS.md`](ENTERPRISE-READINESS-SPECS.md) | Managed Postgres and migrations, Mongo cutover, Cognito everywhere, audit and metering, Stripe billing, SLOs and DR, compliance scaffolding                                                    |

## Operational references

| Document                                                                                       | Purpose                                                                  |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`LLM_INTEGRATION.md`](LLM_INTEGRATION.md)                                                     | Deprecated discovery approach (public embeddings endpoints are disabled) |
| [`costs/RUNBOOK.md`](costs/RUNBOOK.md), [`costs/DATA_DICTIONARY.md`](costs/DATA_DICTIONARY.md) | AWS cost dashboard operations                                            |
| [`gap-report.md`](gap-report.md), [`implementation-plan.md`](implementation-plan.md)           | Earlier (2025) audit and plan, superseded by the PRDs and specs above    |
| [`../infra/alchemy/README.md`](../infra/alchemy/README.md)                                     | Infrastructure: stacks, offline plan, local dev, deploy, adoption        |
