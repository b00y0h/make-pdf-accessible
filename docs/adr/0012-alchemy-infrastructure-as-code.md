# ADR-0012: Infrastructure as code in TypeScript with Alchemy, replacing Terraform

- **Status:** Accepted
- **Date:** 2026-12-06 (amended 2026-12-06: Cloudflare provider added)
- **Deciders:** Founder (product and engineering)
- **Scope:** How every AWS resource is declared, planned, deployed and kept in state; the infrastructure CI workflow
- **Related:** ADR-0010 (amended by this ADR), ADR-0009, `docs/AWS-DEPLOYMENT-SPECS.md` Spec 10, `infra/alchemy/README.md`, ADR-0013

## Context

The infrastructure is written in Terraform (HCL): a platform root (`infra/terraform/*.tf`, about 6,300 lines), an account layer, a bootstrap root for S3 state buckets and DynamoDB lock tables, a marketing-preview root, a static-site module and a cost-report root. Very little of it has ever been applied. In the dev account (403030570295) the bootstrap state buckets and lock tables exist, the account layer was applied only for the GitHub OIDC provider, and the marketing-preview root is live (bucket, CloudFront distribution and deploy role). The prod account has nothing. The platform root has never been applied, and most of it describes the 2025 design that the ratified ADRs replace: DocumentDB, OpenSearch, the `documents`/`jobs`/`user_sessions` DynamoDB tables (ADR-0006), the v1 state machine, router and processing Lambdas with their queues (ADR-0002), and a Cognito pool that ADR-0007 will rewrite.

The owner wants the infrastructure in TypeScript, using Alchemy (alchemy.run), so it lives in the same language as the dashboard and marketing site, can share types and constants with them, and can be exercised locally. The owner also wants to avoid AWS costs while building: nothing gets deployed until the end-to-end check before launch.

Constraints: ADR-0010's account layout, per-environment isolation and OIDC-only CI stay as they are; DNS stays at DNSimple; whatever replaces Terraform must be able to plan with no AWS account, so pull requests can check infrastructure changes for free.

## Decision

We will declare all AWS infrastructure with Alchemy v2 (`alchemy` and `@alchemy.run/aws`, pinned to an exact version, 2.0.0-beta.88 at adoption) in a standalone TypeScript package, `infra/alchemy`, and delete the Terraform code.

- **Stacks.** One Alchemy stack per Terraform root that is kept: `stacks/account.ts` (stages `nonprod` and `prod`: GitHub OIDC provider and platform network), `stacks/platform.ts` (stages `dev`, `staging`, `prod`) and `stacks/marketing-preview.ts` (stage `dev`). Settings that were in `*.tfvars` live in `src/config.ts`; reusable pieces (the Terraform `static-site` module) are TypeScript functions in `src/constructs/`. Resources the build order adds go in `src/platform/<area>.ts`, composed by `stacks/platform.ts`.
- **State.** Each environment keeps its state in its own DynamoDB table in its own account, `alchemy-state-pdf-accessibility-<env>`, encrypted with the table's own KMS key; the account stack uses `alchemy-state-pdf-accessibility-account`. This replaces the bootstrap root's S3 buckets and lock tables and keeps ADR-0010's rule that one environment's deploy role cannot reach another environment's state. Every stack refuses to run with credentials for another account, as Terraform's `allowed_account_ids` did.
- **Planning without AWS.** `pnpm plan:offline` plans every stack and stage against a local AWS emulator (moto, through `infra/alchemy/scripts/offline_aws.py`) with fake credentials and local state. CI runs it on every pull request with typechecking and unit tests. A plan against a real account (`alchemy plan`, read-only plan role) is available once an environment exists.
- **Deploys** are manual: `alchemy deploy` from an administrator profile, or the `infra-ci.yml` manual run in the `<env>-infrastructure` GitHub environment. A push to `main` no longer applies anything.
- **Scope of the port.** Everything that exists in AWS, and everything the ratified ADRs keep, is ported: the account layer, the marketing preview, the static-site module, and from the platform root the GitHub deploy, plan and web-deploy roles and the marketing site with its certificate, log bucket and WAF (ADR-0009). Resources the ADRs remove are not ported, and resources that a build step will redesign are written fresh in Alchemy by that step from the ADR, not translated from the 2025 code (table below). The Terraform stays in git history (last commit before removal: `0b7493e`).
- **Gaps.** Where Alchemy has no typed resource, we use `AWS.CloudControl.Resource` (any CloudFormation type through the Cloud Control API) before reaching for anything else. DNS records stay manual at DNSimple: certificates use `dnsValidation: "external"`, and a deploy waits for the validation records.

### AWS coverage for what the build order needs (checked against 2.0.0-beta.88)

Since ADR-0013, most rows below (Aurora, Step Functions, ECS and Fargate, DynamoDB, CloudFront) are no longer built on AWS; the Cloudflare resources that replace them, all in `@alchemy.run/cloudflare` 2.0.0-beta.88, are listed in `docs/AWS-DEPLOYMENT-SPECS.md` Spec 11. The table is kept as the record of the coverage check.

| Need (ADR, build step)                                                    | Alchemy resource                                                                                | Status                                                      |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Aurora Serverless v2 with the Data API (0006, step 5)                     | `RDS.DBCluster` (`serverlessV2ScalingConfiguration`, `enableHttpEndpoint`), `RDS.DBInstance`    | Covered                                                     |
| Step Functions with Distributed Map (0002, step 8)                        | `StepFunctions.StateMachine` (ASL definition, so Distributed Map is just JSON)                  | Covered                                                     |
| Evidence bucket with Object Lock per environment (0004, step 7)           | `S3.Bucket` (`objectLockEnabled`, `objectLockConfiguration: { mode, days or years }`)           | Covered                                                     |
| RSA-3072 signing key and tier keys (0004, 0008)                           | `KMS.Key` (`keySpec`, `keyUsage: "SIGN_VERIFY"`, key policy), `KMS.Alias`                       | Covered (planned in a prototype)                            |
| ECS and Fargate tasks, ECR repositories (0002, 0003)                      | `ECS.Cluster`, `ECS.TaskDefinition`, `ECR.Repository` (lifecycle policy)                        | Covered                                                     |
| DynamoDB `page_tasks`, `artifact_index`, `crawl_frontier` with TTL (0001) | `DynamoDB.Table` (`timeToLiveSpecification`)                                                    | Covered                                                     |
| EventBridge bus and Scheduler (0002, inventory)                           | `EventBridge.EventBus`, `EventBridge.Rule`, `Scheduler.Schedule`                                | Covered                                                     |
| HTTP API with JWT authorizer, custom domain (API)                         | `ApiGatewayV2.Api`, `Authorizer`, `Route`, `Stage`, `DomainName`, `ApiMapping`                  | Covered                                                     |
| Cognito pools, clients, SAML/OIDC providers (0007, step 13)               | `Cognito.UserPool`, `UserPoolClient`, `IdentityProvider`, `UserPoolDomain`                      | Covered                                                     |
| Bedrock Guardrail (0011, step 10)                                         | none                                                                                            | Gap: `CloudControl.Resource` with `AWS::Bedrock::Guardrail` |
| SES identity for reports (inventory)                                      | `SES.EmailIdentity`                                                                             | Covered                                                     |
| SCPs, organization trail (0010, step 16)                                  | `Organizations.Policy`, `PolicyAttachment`, `CloudTrail.Trail` (`isOrganizationTrail`)          | Covered                                                     |
| Cross-region replication and backups (enterprise Spec 6)                  | `S3.Bucket` (`replication`), `Backup.BackupPlan`; second region through a second provider layer | Covered                                                     |
| DNS records at DNSimple                                                   | none (Alchemy has no DNSimple provider)                                                         | Gap: manual records, as today                               |
| WAF, ACM, CloudFront, response headers policy (0009)                      | `WAFv2.WebACL`, `ACM.Certificate`, `CloudFront.*`                                               | Covered (ported)                                            |

### What was not ported, and where it comes back

| Terraform                                                                                                                                      | Why not ported                                                             | Comes back in                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| `documentdb.tf`, `documentdb-test.tf`, `opensearch.tf`, `lambda-layers.tf`, the DynamoDB `documents`/`jobs`/`user_sessions` tables             | ADR-0006 removes them                                                      | Never                                                     |
| `step_functions.tf` (v1), `router.tf`, `processing-lambdas.tf`, the v1 SQS queues and their alarms, the worker and v1 service ECR repositories | ADR-0002 replaces the v1 pipeline (Pipeline Spec 9 retires it)             | Pipeline Specs 4, 5 and 6 (`src/platform/pipeline.ts`)    |
| `lambda.tf`, `api_gateway.tf` (API Lambda and HTTP API)                                                                                        | Wired to DocumentDB, the retired tables and the v1 queues                  | Enterprise Spec 1 (API on the Data API)                   |
| `s3.tf` storage buckets, the S3/SQS KMS keys, `sns.tf`, `secrets.tf`, `monitoring.tf`                                                          | Redesigned by ADR-0008 (tenant prefixes, tier keys) and the pipeline specs | Enterprise Spec 1 and Pipeline Spec 4                     |
| `cognito.tf`                                                                                                                                   | ADR-0007 is on hold and will rewrite it                                    | Enterprise Spec 3                                         |
| `cloudfront.tf` web distribution, `web_assets` bucket, dashboard distribution                                                                  | AWS deployment Spec 6 retires `web/`; the dashboard hosting is undecided   | Spec 6 (delete) and a dashboard hosting decision          |
| `bootstrap/`                                                                                                                                   | Replaced by Alchemy's state tables                                         | `alchemy state bootstrap` (see `infra/alchemy/README.md`) |
| `cur-athena/`                                                                                                                                  | Never applied; AWS now delivers cost data through Data Exports (CUR 2.0)   | The cost dashboard work, with `BCMDataExports.Export`     |
| The Lambda-deploy and API-deploy GitHub roles                                                                                                  | The functions they deploy are not ported                                   | With the API and pipeline functions                       |

## Alternatives Considered

- **Keep Terraform.** Mature, with TFLint, Checkov and a large provider. It does not meet the owner's wish for one language, and `terraform plan` cannot run without an AWS account, so pull requests from forks and Dependabot never get a plan today.
- **AWS CDK.** TypeScript and first-party, but it deploys through CloudFormation (slow, opaque failures, stack limits), and has no local emulation or offline plan.
- **Pulumi.** TypeScript and mature; its state service is a paid product or another bucket to run, and its local story relies on LocalStack. A reasonable fallback if Alchemy's beta proves unstable (see Consequences).
- **SST.** Built on Pulumi; aimed at application stacks rather than account-level infrastructure such as SCPs and networks.
- **Alchemy 0.x (the stable line before v2).** Narrower AWS coverage and no local emulator; v2 is what alchemy.run documents now.

## Consequences

**Positive**

- One language for the apps and the infrastructure; config, domain names and role subjects are unit-tested TypeScript (`infra/alchemy/test/`).
- Every pull request gets a real plan of every stack and stage for free, without AWS credentials.
- `alchemy dev` can run most of the platform on a laptop against Alchemy's floci emulator (Lambda, ECS, S3, DynamoDB, RDS with the Data API, Step Functions, EventBridge, SQS, SNS, KMS, Secrets Manager, Cognito, API Gateway, CloudFront), which fits building without AWS costs.
- Since ADR-0013, `alchemy dev` runs the Cloudflare side (Workers, R2, Queues, Workflows, Containers through Docker) on Cloudflare's real local runtime, which replaces most of what the emulator was for.
- State moves from three bootstrap resources per environment to one table per environment that Alchemy creates.

**Negative / Trade-offs**

- Alchemy v2 is a beta (2.0.0-beta.88), released several times a week, built on Effect 4, which is also new. We pin exact versions, upgrade deliberately with an offline plan of every stack in the same pull request, and read the changelog before each bump. If a beta regression blocks a deploy, the fallback is to stay on the last good version; if the project stalls, Pulumi is the nearest replacement and the stacks' structure ports to it directly.
- Smaller ecosystem: no TFLint or Checkov equivalent. Tag rules and trust rules move into unit tests, and Trivy's IaC scan no longer applies to this directory.
- The offline plan's emulator (moto) does not implement every AWS read call; `scripts/offline_aws.py` answers "nothing exists" for the few an Alchemy plan needs, and a new resource type may need another shim.
- An `alchemy plan` probes AWS for resources it has no state for, so a real-account plan needs a read-only role, and the plan role needs write access to its environment's state table for the plan's short lease.
- The live resources that Terraform created have to be adopted once (`alchemy deploy --adopt`); a CloudFront distribution cannot be adopted by name, so the dev preview gets a new distribution and the old one is deleted by hand (runbook in `infra/alchemy/README.md`).

**Neutral / Follow-ups**

- `docs/AWS-DEPLOYMENT-SPECS.md` Spec 10 records the migration; specs and PRDs now name `infra/alchemy` paths.
- Adopt the dev preview and OIDC provider, then empty and delete the Terraform state buckets and lock tables when nothing reads them (owner).
- Revisit when Alchemy v2 leaves beta: drop the pin to a caret range and record it here.

## Amendments

- 2026-12-06 (ADR-0013): Alchemy now declares Cloudflare resources too, through `@alchemy.run/cloudflare` pinned to the same exact version as the AWS provider, in the same stacks and the same per-environment state tables. Cloudflare resources go in `src/platform/<area>.ts` like AWS ones. Once the `makepdfaccessible.com` zone moves to Cloudflare, DNS records are managed in Alchemy instead of by hand at DNSimple, and certificate validation records for the AWS side are no longer needed because nothing public is served from AWS.
