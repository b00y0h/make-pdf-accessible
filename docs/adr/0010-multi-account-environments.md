# ADR-0010: Separate AWS accounts for dev and prod under AWS Organizations, staging in the dev account, with per-environment Terraform state and GitHub OIDC roles

- **Status:** Accepted
- **Date:** 2026-09-28 (amended 2026-10-10: two workload accounts; staging runs in the dev account; amended 2026-12-06: infrastructure in Alchemy, ADR-0012; amended 2026-12-06: no network in the account layer; Cloudflare nonprod and prod accounts)
- **Deciders:** Founder (product and engineering)
- **Scope:** AWS account structure, infrastructure state, CI/CD credentials
- **Related:** `docs/ENTERPRISE-READINESS-PRD.md`, `docs/AWS-DEPLOYMENT-SPECS.md`, ADR-0008, ADR-0012, ADR-0013

## Context

All environments share one AWS account and are distinguished by a Terraform `environment` variable and a random suffix. Terraform state is local (the README suggests creating a `backend.tf`); a binary plan file was committed to the repository. The CI workflows exist for OIDC deployment but assume a single account. Buyers ask where production data lives and whether developers can reach it. ITHAKA's lesson was that enterprise accounts run service control policies that block deployment shortcuts; we should hold ourselves to the same standard so our Terraform works in a locked-down customer account when a System-tier customer wants one.

Constraints: small team; one Terraform root today; accounts cost nothing, but each copy of the platform stack carries an always-on cost (NAT gateways, DocumentDB, OpenSearch Serverless); blast radius and least privilege matter for SOC 2.

## Decision

We will run an AWS Organization (management account `reversetype`) with `dev` and `prod` member accounts, signed into through IAM Identity Center. Staging runs in the dev account beside dev, with its own infrastructure state, data, keys and deploy roles. What IAM makes account-wide, the GitHub OIDC provider and the IAM Roles Anywhere trust anchor, lives in an account layer (`infra/alchemy/stacks/account.ts`) that both environments share; since ADR-0013 there is no VPC or NAT gateway. Cloudflare mirrors the split with a `nonprod` account (dev and staging) and a `prod` account. A `security` account for CloudTrail, Config and GuardDuty aggregation is added when SOC 2 work starts, and staging moves to its own account if a customer or auditor requires it. We apply service control policies that deny public S3 access, IAM user creation and unapproved regions, and keep one Terraform root deployed once per environment with a partial S3 backend configured per environment (`infra/terraform/environments/<env>.backend.hcl`) and per-environment tfvars. GitHub Actions assumes a per-account OIDC role; production applies require an environment approval and run only from `main`. No long-lived AWS credentials exist anywhere. The one exception to long-lived deploy credentials is Cloudflare, which has no OIDC federation for its API: each GitHub environment holds a Cloudflare API token scoped to its account and resources, rotated every 90 days (ADR-0013).

## Alternatives Considered

- **One account with Terraform workspaces** — Cheapest, but shared IAM, shared quotas, shared blast radius; fails most security questionnaires.
- **Three accounts (dev, staging, prod):** A separate staging account keeps staging honest, but it adds a third copy of the platform's always-on cost before there is traffic to stage. Deferred until there is.
- **Two accounts with staging deferred:** No always-on cost for staging, but dev is then the only place to try a change before prod. Staging in the dev account gives a pre-production stage that shares the dev account's network and fixed costs.
- **Account per tenant** — Only as a System-tier option (ADR-0008), not the default.

## Consequences

**Positive**

- Hard isolation of production data; least-privilege CI roles per account; a clean answer for HECVAT and SOC 2; our Terraform is proven against SCPs.

**Negative / Trade-offs**

- Staging shares the dev account's IAM boundary and quotas (Bedrock tokens, KMS request rates) and the nonprod Cloudflare account's limits. Separation between dev and staging rests on per-environment state, naming and role trust conditions (staging's roles accept only `main` and staging's own GitHub environments), not on an account boundary, and staging load tests use dev's headroom.
- Three environments to keep in sync across two accounts; certificates and DNS validation per environment; more bootstrap work (state buckets, the account layer) before the first apply.
- Cross-account access for support and observability must be designed (roles, not shared credentials).

**Neutral / Follow-ups**

- State: one Alchemy state table per environment in its own account (`alchemy-state-pdf-accessibility-<env>`, ADR-0012), replacing the Terraform bootstrap's state buckets and lock tables.
- Account layer for the OIDC provider and the Roles Anywhere trust anchor (`infra/alchemy/stacks/account.ts`); see `docs/AWS-DEPLOYMENT-SPECS.md` Specs 8, 10 and 11.
- Create the two Cloudflare accounts and their scoped API tokens (owner action, Spec 11).
- Remove the committed `tfplan` and `.bak` files; ignore plan files in git.

## Amendments

- 2026-12-06: Infrastructure moved from Terraform to Alchemy (ADR-0012). Per-environment state is now an Alchemy state table per environment instead of an S3 bucket and lock table; the account layer is `infra/alchemy/stacks/account.ts`. The account layout and the isolation rules are unchanged. The title and Context still say Terraform because that was the tool when this was decided.
- 2026-12-06 (ADR-0013): The account layer no longer has a VPC or NAT gateway, because no AWS workload needs one; it gains the IAM Roles Anywhere trust anchor. Cloudflare gets a `nonprod` and a `prod` account mirroring the AWS split, deployed with scoped Cloudflare API tokens, the only long-lived deploy credentials. The Context still describes the NAT cost because that drove the 2026-10-10 decision.
