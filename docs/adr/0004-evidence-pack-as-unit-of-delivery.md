# ADR-0004: The signed, immutable evidence pack is the unit of delivery

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10 with Object Lock mode per environment and a 3-year default retention; amended 2026-12-06: evidence stays in S3 and KMS while the pipeline runs on Cloudflare)
- **Deciders:** Founder (product and engineering)
- **Scope:** Outputs, storage, compliance posture
- **Related:** `docs/REMEDIATION-PIPELINE-PRD.md`, `docs/ENTERPRISE-READINESS-PRD.md`, ADR-0001, ADR-0003, ADR-0013

## Context

Every vendor claims a percentage. A compliance office facing a complaint needs to show, per document, what was done, by which tool and version, what a validator said, what a person checked, and when. Today the platform stores hardcoded scores in a document record; nothing survives that a customer could hand to a regulator. The FTC's order against accessiBe shows the liability of unsupported claims. ITHAKA stores the full job event log next to the remediated PDF, which is the right instinct but not a portable, signed record.

Constraints: storage cost; retention obligations vary (1 to 7 years); packs must be verifiable without our service.

## Decision

We will produce, for every completed job, an evidence pack: `evidence.json` (versioned schema), the raw validator reports (veraPDF, axe, HTML validator), per-element semantic QA scores, the stage timeline, tool and model versions, and reviewer sign-off where applicable, plus a manifest signed with an asymmetric KMS key. Packs are written to an S3 bucket with Object Lock for the tenant's retention period and are exportable as JSON and as a tagged PDF. Prod uses compliance mode; dev and staging use governance mode so test packs can be removed. Retention defaults to 3 years and is extended per tenant by contract: compliance-mode retention can be extended but never shortened, so a short default is the reversible choice. A document's status (`remediated`, `verified`) is derived from its pack, never set by hand. The pipeline runs on Cloudflare (ADR-0013), but the evidence bucket and the signing key stay in AWS, because R2 bucket locks can be removed by an account administrator and Cloudflare has no hardware-backed signing keys. The evidence step writes to S3 and calls KMS with short-lived credentials from IAM Roles Anywhere; customers download packs through the API with short-lived presigned URLs.

## Alternatives Considered

- **Store a score and a report in the database** — Mutable, not portable, not verifiable, and what we have today.
- **Rely on the customer to run their own checker** — Puts the burden on the least-resourced party and produces no chain of custody for our work.
- **Third-party attestation service** — Adds cost and dependency; a signed manifest with a public key achieves verification.
- **Blockchain anchoring** — Unnecessary; KMS signatures plus Object Lock give integrity and immutability.

## Consequences

**Positive**

- A defensible per-document record; a differentiator no competitor offers.
- Publishing accuracy becomes a matter of aggregating packs.

**Negative / Trade-offs**

- Storage grows (raw validator output can be hundreds of KB per document); Object Lock makes accidental writes permanent, so retention defaults need legal input.
- Schema versioning discipline is required forever.

**Neutral / Follow-ups**

- Publish the schema and a verification script so customers can validate packs offline.
- Default retention is 3 years, extendable per tenant (decided 2026-10-10). Confirm with legal counsel before the first customer pack is written.

## Amendments

- 2026-12-06 (ADR-0013): The Decision now says why evidence stays on AWS while everything around it moves to Cloudflare: Object Lock compliance mode and KMS have no Cloudflare equivalent. The evidence step reaches AWS through IAM Roles Anywhere. Mode, retention and signature design are unchanged.
