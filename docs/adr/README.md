# Architecture Decision Records

One decision per file, MADR-style, numbered sequentially. New decisions start as **Proposed** and become **Accepted** when ratified. **Proposed (on hold)** means a proposal that is not being implemented until a named condition is met; the ADR states the condition.

Amendments: while nothing is deployed to production, an Accepted ADR may be amended in place. The amendment is recorded in the ADR's Date line and in an `## Amendments` list at the end of the file, with the date and what changed. Once the platform runs in production, a changed decision is recorded as a new ADR that supersedes the old one.

| ADR                                                           | Title                                                                                                                | Status             |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------ |
| [0001](0001-on-demand-remediation-with-content-hash-cache.md) | Remediate on demand and cache artifacts by content hash                                                              | Accepted           |
| [0002](0002-page-parallel-step-functions.md)                  | Page-parallel orchestration on Cloudflare Workflows with Containers                                                  | Accepted           |
| [0003](0003-pluggable-engine-pdfix-first.md)                  | Pluggable remediation engine; PDFix with veraPDF first, Adobe Auto-Tag second                                        | Accepted           |
| [0004](0004-evidence-pack-as-unit-of-delivery.md)             | The signed, immutable evidence pack is the unit of delivery                                                          | Accepted           |
| [0005](0005-html-first-output.md)                             | HTML first for text-heavy web documents; PDF/UA when it must remain a PDF                                            | Accepted           |
| [0006](0006-aurora-postgresql-system-of-record.md)            | Managed PostgreSQL as system of record, pipeline state included                                                      | Accepted           |
| [0007](0007-cognito-identity-with-federation.md)              | Cognito is the identity layer with per-tenant SAML/OIDC federation                                                   | Proposed (on hold) |
| [0008](0008-pooled-multitenancy-with-tenant-keys.md)          | Pooled multi-tenancy with RLS, tenant-prefixed storage and tenant-scoped KMS keys                                    | Accepted           |
| [0009](0009-marketing-site-static-export-on-s3-cloudfront.md) | Marketing site as a static Next.js export on Cloudflare Workers static assets                                        | Accepted           |
| [0010](0010-multi-account-environments.md)                    | Dev and prod accounts; staging in the dev account                                                                    | Accepted           |
| [0011](0011-bedrock-model-strategy.md)                        | Claude models on Bedrock, configured by role, eval-gated                                                             | Accepted           |
| [0012](0012-alchemy-infrastructure-as-code.md)                | Infrastructure as code in TypeScript with Alchemy, replacing Terraform                                               | Accepted           |
| [0013](0013-hybrid-cloudflare-aws-hosting.md)                 | Hybrid hosting: Cloudflare for compute, storage and web; a serverless AWS slice for keys, models and locked evidence | Accepted           |

Template: the `spec-author` skill's ADR reference. Related PRDs live in `docs/*-PRD.md`; execution specs in `docs/*-SPECS.md`.

What remains to implement these decisions, in dependency order: [`../ADR-COMPLETION-PLAN.md`](../ADR-COMPLETION-PLAN.md).
