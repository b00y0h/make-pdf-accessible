# Make PDF Accessible — Deployment (Cloudflare and AWS) and Marketing Site Implementation Specs

These specs make the Terraform root deployable, add the marketing site on AWS, and set up per-environment delivery. Starting state: `infra/terraform` did not pass `terraform validate` (duplicate resources, undefined locals and data sources, provider-schema errors), a binary `tfplan` and `.bak` files were committed, state was local, and the marketing distribution in `domains.tf` pointed at the web app's bucket. They implement `docs/MARKETING-SITE-PRD.md`, ADR-0009 and ADR-0010, and the environment items of `docs/ENTERPRISE-READINESS-PRD.md`.

Specs 1 to 5 were implemented in the same change that introduced this document; their status is marked. Specs 6 and 7 are follow-ups. Spec 8 puts staging in the dev account (decided 10 October 2026).

Spec 10 (6 December 2026, ADR-0012) moved the infrastructure from Terraform to Alchemy. Specs 1 to 5, 8 and 9 describe the Terraform that was built at the time and are kept as history: their `infra/terraform` paths now live in `infra/alchemy` as Spec 10 lists. Specs 6 and 7 are rewritten for Alchemy.

Spec 11 (6 December 2026, ADR-0013) moves the platform to Cloudflare with a serverless AWS slice for KMS, the Object-Locked evidence and audit buckets, Bedrock, SES and, if ADR-0007 is accepted, Cognito. It removes the account network (VPC and NAT) and replaces the CloudFront marketing site with a Worker. Where Specs 3, 5, 8, 9 and 10 describe S3, CloudFront, the VPC or NAT, they are history.

---

## Spec 1 — Make the Terraform root validate

**Status:** Done.

### Problem

`terraform init -backend=false && terraform validate` failed with duplicate `aws_apigatewayv2_domain_name.api` and `aws_apigatewayv2_api_mapping.api` (in `api_gateway.tf` and `domains.tf`), duplicate `locals.lambda_functions` (`ecr.tf` and `processing-lambdas.tf`), a duplicate `step_functions_state_machine_arn` output, references to undefined `local.app_name`, `data.aws_region.current`, `aws_sns_topic.alerts`, `aws_sns_topic.notifications`, `aws_s3_bucket.pdf_accessible` and `aws_sqs_queue.dlq`, an unsupported `performance_insights_enabled` argument on `aws_docdb_cluster_instance`, `tags` on `aws_lambda_layer_version` and `aws_cloudwatch_dashboard`, and inline `lifecycle_policy` blocks inside `aws_ecr_repository`. 18 files were not `terraform fmt` clean.

### Files to touch

| File                                                 | Action                                                                                                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `infra/terraform/api_gateway.tf`                     | Delete the optional custom-domain and mapping resources (owned by `domains.tf`)                           |
| `infra/terraform/step_functions.tf`                  | Delete outputs (moved to `outputs.tf`)                                                                    |
| `infra/terraform/outputs.tf`                         | Add `step_functions_state_machine_name`, `s3_bucket_pdf_accessible`                                       |
| `infra/terraform/locals.tf`                          | Add `app_name = var.project_name`                                                                         |
| `infra/terraform/main.tf`                            | Add `data "aws_region" "current"`                                                                         |
| `infra/terraform/ecr.tf`                             | Rename the list local to `service_repositories`; drop `ocr`, `structure`, `router` (owned elsewhere)      |
| `infra/terraform/documentdb.tf`                      | `enable_performance_insights`                                                                             |
| `infra/terraform/lambda-layers.tf`                   | Remove `tags` from layer versions                                                                         |
| `infra/terraform/processing-lambdas.tf`, `router.tf` | Move lifecycle policies to `aws_ecr_lifecycle_policy` resources; fix DLQ reference; remove dashboard tags |
| `infra/terraform/sns.tf`                             | Create: KMS key with CloudWatch grant, `alerts` and `notifications` topics, optional e-mail subscription  |
| `infra/terraform/s3.tf`                              | Add `pdf_accessible` bucket with encryption, versioning, public-access block, lifecycle                   |
| `infra/terraform/variables.tf`                       | Add `alerts_email`                                                                                        |
| all `*.tf`                                           | `terraform fmt -recursive`                                                                                |

### Acceptance criteria

1. `terraform init -backend=false && terraform validate` succeeds with the AWS provider 5.x.
2. `terraform fmt -check -recursive` reports no files.
3. No ECR repository name is declared twice (`ecr.tf` vs `processing-lambdas.tf` vs `router.tf`).

### Implementation

1A. Apply the edits in the table; each is a mechanical change verified by re-running validate until it reports success.
1B. Run `terraform fmt -recursive`.

---

## Spec 2 — Remove committed artifacts and ignore plan files

**Status:** Done.

### Problem

`infra/terraform/tfplan` (a binary plan containing resolved values), `outputs.tf.bak` and `step-functions.tf.bak` were tracked.

### Files to touch

| File                                                                                                | Action                                                               |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `infra/terraform/tfplan`, `infra/terraform/outputs.tf.bak`, `infra/terraform/step-functions.tf.bak` | Delete (git rm)                                                      |
| `.gitignore`                                                                                        | Add `*.tfplan`, `tfplan`, `plan_output.txt`, `infra/terraform/*.zip` |

### Acceptance criteria

1. `git ls-files infra/terraform` contains no `tfplan`, `.bak` or `.zip` entries.

---

## Spec 3 — Environment-aware domains and the static-site module for the marketing site

**Status:** Done. The Terraform `outputs.tf` `application_urls` exception no longer applies: ADR-0012's `infra/alchemy/stacks/platform.ts` derives `applicationUrls` from `domainsFor()` (`domains.root`, `domains.dashboard`, `domains.api`).

### Problem

`domains.tf` hard-coded `makepdfaccessible.com` for every environment (CloudFront aliases must be globally unique, so dev and prod could not coexist) and defined a marketing distribution whose origin was the web app's `web_assets` bucket. The PRD requires a private bucket, OAC, security headers, a `www` redirect, real 404s and WAF.

### Files to touch

| File                                                                                                                         | Action                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/terraform/modules/static-site/{versions,variables,main,outputs}.tf`, `functions/viewer-request.js.tftpl`, `README.md` | Create: reusable module                                                                                                               |
| `infra/terraform/marketing.tf`                                                                                               | Create: `module "marketing_site"` and its outputs                                                                                     |
| `infra/terraform/domains.tf`                                                                                                 | Replace the hard-coded locals with environment-aware ones; delete `aws_cloudfront_distribution.marketing`; update `dns_configuration` |
| `infra/terraform/outputs.tf`                                                                                                 | Point `cloudfront_distributions_domains.marketing` and `application_urls` at the module and locals                                    |
| `infra/terraform/variables.tf`                                                                                               | Add `root_domain`, `marketing_extra_connect_src`, `marketing_extra_frame_src`, `marketing_extra_script_src`                           |
| `infra/terraform/github_oidc.tf`                                                                                             | Allow the web-deploy role to write `*-marketing-*` buckets and list buckets/distributions                                             |

### Acceptance criteria

1. In `prod`, aliases are `makepdfaccessible.com` and `www.makepdfaccessible.com`; in `dev`, `dev.makepdfaccessible.com` only; dashboard and API follow `dashboard[-env].` and `api[-env].`.
2. `curl -I https://www.makepdfaccessible.com/pricing` returns 301 to `https://makepdfaccessible.com/pricing/`; `/pricing/` returns 200 with HSTS, CSP and `X-Frame-Options: DENY`; `/missing/` returns 404 with the exported `404.html`.
3. The bucket has no public access; only the distribution's ARN may `GetObject`.
4. `terraform validate` succeeds; `tflint` reports no missing tags on the bucket or distribution.

### Implementation

3A. Module `main.tf`: bucket (BucketOwnerEnforced, versioning, SSE-S3, lifecycle), OAC, CloudFront Function (`cloudfront-js-2.0`) templated with `primary_domain` and `redirect_hosts`, response headers policy (HSTS preload, generated CSP, XCTO, frame DENY, referrer policy, Permissions-Policy, COOP), distribution with managed `CachingOptimized`, 403/404 → `/404.html`, optional logging and WAF.
3B. `domains.tf` locals:

```hcl
locals {
  root_domain   = var.root_domain
  is_production = contains(["prod", "production"], var.environment)
  domain_name   = local.is_production ? local.root_domain : "${var.environment}.${local.root_domain}"
  domains = {
    root      = local.domain_name
    www       = "www.${local.root_domain}"
    dashboard = local.is_production ? "dashboard.${local.root_domain}" : "dashboard-${var.environment}.${local.root_domain}"
    api       = local.is_production ? "api.${local.root_domain}" : "api-${var.environment}.${local.root_domain}"
  }
  marketing_aliases        = local.is_production ? [local.domains.root, local.domains.www] : [local.domains.root]
  marketing_redirect_hosts = local.is_production ? [local.domains.www] : []
}
```

3C. `marketing.tf` instantiates the module with the existing ACM certificate (`aws_acm_certificate_validation.main`), the existing WAF and log bucket, and `api_origin = "https://${local.domains.api}"`.

---

## Spec 4 — Remote state per environment and CI wiring

**Status:** Done (Terraform side); the GitHub environments and account bootstrap are operator steps. Operator state on 2026-10-11: the dev account is bootstrapped for dev and staging and has the GitHub OIDC provider; the prod account exists but has no bootstrap, account layer or roles; the `<env>-infrastructure` and `<env>-api` GitHub environments do not exist yet; no plan role is defined.

### Problem

State was local; `infra-ci.yml` ran `terraform init` and `terraform plan` with no backend or variable file, so a CI plan could not succeed (the `github_repo` variable has no default).

### Files to touch

| File                                                                 | Action                                                                                                                     |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `infra/terraform/backend.tf`                                         | Create: partial `backend "s3" {}`                                                                                          |
| `infra/terraform/environments/{dev,staging,prod}.backend.hcl`        | Create                                                                                                                     |
| `infra/terraform/environments/{dev,staging,prod}.tfvars`             | Create                                                                                                                     |
| `infra/terraform/bootstrap/{main,variables,outputs}.tf`, `README.md` | Create: state bucket + lock table per account                                                                              |
| `.github/workflows/infra-ci.yml`                                     | `terraform init -backend-config=environments/<env>.backend.hcl`; `plan`/`apply` with `-var-file=environments/<env>.tfvars` |
| `infra/terraform/README.md`                                          | Document the flow                                                                                                          |

### Acceptance criteria

1. `terraform init -backend-config=environments/dev.backend.hcl` succeeds in the dev account after bootstrap; the state object lands at `platform/terraform.tfstate`.
2. A pull request runs `plan` against dev; a push to `main` applies to prod behind the `prod-infrastructure` environment approval.
3. Each environment's infrastructure CI role can only reach its own `pdf-accessibility-terraform-state-<env>` bucket (the `platform/` key) and `pdf-accessibility-terraform-locks-<env>` table (`github_oidc.tf`, tightened in Spec 8).

### Implementation

4A. Operator: create the AWS Organization and the dev and prod accounts (ADR-0010); in each, run `bootstrap` with that account's environments (dev and staging in the dev account, prod in the prod account; see `infra/terraform/README.md`) and then the `account` layer with an administrator credential; run the first `terraform apply` of the root from a workstation so the OIDC roles exist; add the GitHub secrets at the scopes listed in `infra/terraform/GITHUB_OIDC_SETUP.md`. `AWS_INFRASTRUCTURE_CI_ROLE_ARN` (dev's role) and `AWS_REGION` go at repository level, because `security-monitoring` declares no environment, and `AWS_INFRASTRUCTURE_CI_ROLE_ARN` again on each `<env>-infrastructure` environment with that environment's role for `terraform-apply`. `terraform-plan` reads the repository secret `AWS_INFRASTRUCTURE_PLAN_ROLE_ARN`, a read-only role that no Terraform defines yet; until it is set, pull requests skip the plan. `AWS_WEB_DEPLOY_ROLE_ARN` goes on each `<env>-web` environment, because the web role trusts only that environment. `AWS_ACCOUNT_ID` goes at repository level for `build-and-deploy-lambda.yml`.
4B. The workflow edits are in place; environment names follow the existing `<env>-infrastructure` convention.

---

## Spec 5 — Marketing site app and deploy workflow

**Status:** Done (Next.js 16 and Tailwind CSS 4 static export with 13 routes after the redesign in PR 67; content slices M2 to M5 follow the PRD).

### Problem

No marketing site exists; `web/` is a demo app with a deploy path that cannot run its server build.

### Files to touch

| File                                   | Action                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm-workspace.yaml`                  | Add `apps/*`                                                                                                                                                                                |
| `apps/marketing/**`                    | Create: Next.js static export (home, product, pricing, free-report, check, trust, accessibility, security, bot, 404), design tokens, components, banned-phrase check, Playwright + axe test |
| `.github/workflows/marketing-site.yml` | Create: lint, typecheck, banned phrases, build, axe, deploy on `main` via OIDC to `MARKETING_S3_BUCKET`, invalidate `MARKETING_CLOUDFRONT_DISTRIBUTION_ID`                                  |
| `tsconfig.json` (root)                 | Add the project reference                                                                                                                                                                   |

### Acceptance criteria

1. `pnpm --filter mpa-marketing build` produces `apps/marketing/out/` with `index.html`, `pricing/index.html` and `404.html`.
2. `pnpm --filter mpa-marketing test:a11y` runs axe on every exported route with zero violations.
3. `pnpm --filter mpa-marketing check:copy` fails when a banned phrase is present.
4. The workflow deploys on push to `main` and posts the site URL; preview builds upload the `out/` directory as an artifact on pull requests.

### Implementation

5A. `next.config.mjs`: `output: 'export'`, `trailingSlash: true`, `images: { unoptimized: true }`, `reactStrictMode: true`.
5B. Cache headers on upload (workflow): `_next/static/**` and other hashed assets `public, max-age=31536000, immutable`; `*.html` and `*.txt`/`*.xml` `public, max-age=0, must-revalidate`.
5C. Repository variables `MARKETING_S3_BUCKET` and `MARKETING_CLOUDFRONT_DISTRIBUTION_ID` come from `terraform output marketing_site_bucket` and `marketing_site_distribution_id`; the workflow falls back to tag-based discovery when they are unset.
5D. Until `AWS_WEB_DEPLOY_ROLE_ARN` is set for the target environment (4A), a push to `main` skips the deploy job's steps with a notice rather than failing; a manual run fails with the same message.

For the non-production preview (a manual run that deploys any branch to dev or staging), see Spec 9.

---

## Spec 6 — Retire `web/` and the legacy marketing distribution references

**Status:** Follow-up.

### Problem

`web/` duplicates the marketing site's purpose with a demo the pipeline cannot back; `web-ci.yml` deploys it to the `web_assets` bucket served by `aws_cloudfront_distribution.web` (`cloudfront.tf`), which is also the origin the old marketing distribution used.

### Files to touch

| File                                                                       | Action                                                                                    |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `web/**`, `.github/workflows/web-ci.yml`                                   | Delete after the marketing site's `/check` replaces the demo                              |
| `infra/alchemy/stacks/platform.ts`                                         | Nothing to delete: the web distribution and `web_assets` bucket were not ported (Spec 10) |
| `playwright.config.ts`, `vitest.workspace.ts`, `tsconfig.json`, `Makefile` | Remove `web` targets                                                                      |

### Acceptance criteria

1. No workflow or infrastructure resource references the `web_assets` bucket or the web distribution.
2. The demo upload path (`/v1/demo/*`) is either removed or points at the marketing site's `/check` flow.

---

## Spec 7 — Multi-account guardrails

**Status:** Follow-up. The prod account exists; the branch rules are done (PR 91 limits `develop` and pull-request trust to dev's roles), so only the organisation layer remains.

### Problem

ADR-0010 requires SCPs and cross-account roles that do not exist yet.

### Files to touch

| File                          | Action                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/alchemy/stacks/org.ts` | Create: AWS Organizations OUs, SCPs (deny public S3, deny IAM users, region allow-list), CloudTrail organization trail; deployed from the management account. Cloudflare's side of the guardrails (member roles, API token policies, audit logs to R2 through Logpush) is in Spec 11. |

### Acceptance criteria

1. Creating an IAM user or a public bucket in any member account is denied by SCP.
2. A CloudTrail organization trail delivers to the security account.

---

## Spec 8 — Staging in the dev account

**Status:** Done in code. Bootstrap applied in the dev account on 10 October 2026 for dev and staging. The account layer has been applied there only partly: the GitHub OIDC provider exists, the network (VPC and NAT) does not. Since ADR-0013 the network is never applied (Spec 11 removes it).

### Problem

ADR-0010 deferred staging until it had its own account. The owner wants staging now, in the dev account (403030570295) beside dev, sharing what can be shared. The root could not be applied twice in one account: it created the GitHub OIDC provider (IAM allows one per URL per account), and each environment built its own VPC with a NAT gateway per AZ. Both environments' roles would also have trusted the same branches and pull requests, and every environment's infrastructure role could read and write every environment's state.

### Files to touch

| File                                          | Action                                                                                                                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/terraform/bootstrap/*`                 | A set of environments per run (dev and staging in the dev account), `staging` mapped to the dev account, `prevent_destroy` on buckets and tables, `business_unit = "RnD"` (AWS rejects `&` in tag values)  |
| `infra/terraform/account/**`                  | Create: GitHub OIDC provider and the platform network (VPC, /20 private subnets, NAT count and interface endpoints per account, free S3 and DynamoDB gateway endpoints), pinned with `allowed_account_ids` |
| `infra/terraform/vpc.tf`                      | Delete; `network.tf` looks the network up by tag                                                                                                                                                           |
| `infra/terraform/github_oidc.tf`, `iam.tf`    | Look up the provider; staging's roles drop `develop` and pull requests; state access limited to the environment's own bucket key and lock table                                                            |
| `infra/terraform/environments/staging.tfvars` | `aws_account_id` of the dev account                                                                                                                                                                        |

### Acceptance criteria

1. The root applies for dev and for staging in the same account once the account layer exists.
2. A pull request or `develop` job can assume dev roles but not staging roles.
3. Each environment's infrastructure role can't read another environment's state.
4. Container image repositories stay per environment until the v2 pipeline promotes images by digest.

---

## Spec 9 — Marketing preview root for non-production environments

**Status:** Done (PR 67); retired 7 December 2026. The marketing Worker (Spec 11) serves dev, and the preview's AWS resources and its Alchemy stack are deleted.

### Problem

The platform root cannot be applied until the account network exists, but the marketing site needed a hosted preview.

### Files to touch

| File                                   | Action                                                                                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/terraform/marketing-preview/**` | Create: a separate root with its own state key that hosts the marketing site for a non-production environment on the `modules/static-site` module, without a custom domain, certificate, WAF or log bucket, plus the `<env>-web` deploy role |

### Acceptance criteria

1. Applying it never touches the platform, account or bootstrap state.
2. `marketing-site.yml` deploys to it through the `<env>-web` GitHub environment.

---

## Spec 10 — Infrastructure as code with Alchemy

**Status:** Done in the change that added ADR-0012. Nothing was deployed.

### Problem

The owner chose Alchemy (TypeScript) over Terraform for infrastructure (ADR-0012). Only the bootstrap, the dev account's OIDC provider and the marketing preview had ever been applied; the platform root was never applied and much of it describes architecture the ADRs retired.

### Files to touch

| File                                                                                        | Action                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `infra/alchemy/stacks/account.ts`                                                           | Create: the account layer (Spec 8): OIDC provider, VPC, /20 private subnets, NAT and interface endpoints per account                             |
| `infra/alchemy/stacks/platform.ts`                                                          | Create: per environment, the GitHub deploy, plan and web-deploy roles; ACM certificate; CloudFront logs bucket; WAF; the marketing site (Spec 3) |
| `infra/alchemy/stacks/marketing-preview.ts`                                                 | Create: the dev preview (Spec 9), shaped so the live resources can be adopted                                                                    |
| `infra/alchemy/src/constructs/static-site.ts`, `viewer-request.ts`                          | Create: the static-site module (Spec 3) as a construct, with the viewer-request function unit-tested                                             |
| `infra/alchemy/src/config.ts`                                                               | Create: accounts, environments and domains (the tfvars and backend files)                                                                        |
| `infra/alchemy/scripts/plan-offline.sh`, `offline_aws.py`                                   | Create: plan every stack against moto with no AWS account                                                                                        |
| `.github/workflows/infra-ci.yml`                                                            | Rewrite: typecheck, test and offline plan on PRs and `main`; manual plan or deploy per stack through `<env>-infrastructure`                      |
| `ci.yml`, `release.yml`, `rollback.yml`, `Makefile`, `dangerfile.ts`                        | Remove the static-key Terraform deploys; point the rest at `infra/alchemy`                                                                       |
| `infra/terraform/**`, `.tflint.hcl`, `.checkov.yaml`, `policies/infrastructure-policy.json` | Delete                                                                                                                                           |

Not ported (rebuilt by the step that needs them, against the ratified ADRs): Lambda, API Gateway, Step Functions v1, ECR, DynamoDB, DocumentDB, OpenSearch, Cognito, SNS, SQS, Secrets Manager, monitoring, the web distribution and bucket, the Lambda and API deploy roles. The Bedrock Guardrail (ADR-0011) has no native Alchemy resource and goes through `AWS.CloudControl.Resource` (`AWS::Bedrock::Guardrail`). DNS stays manual at DNSimple.

### Acceptance criteria

1. `pnpm typecheck`, `pnpm test` and `pnpm plan:offline` pass in `infra/alchemy`, in CI with no AWS credentials.
2. Every stack refuses credentials for the wrong account.
3. The plan role reads only its own environment's state table; the deploy role is assumable only from `<env>-infrastructure`.
4. The live preview bucket, role, OAC, function, headers policy and OIDC provider adopt with `--adopt`; the preview distribution is recreated and the old one deleted by hand (`infra/alchemy/README.md`).

---

## Spec 11 — Hybrid hosting: Cloudflare platform and the serverless AWS slice

**Status:** In progress. The Alchemy groundwork is done (Cloudflare provider, offline Cloudflare plans, account stack without a network, Roles Anywhere trust anchor, workload roles and profiles, R2 buckets, the marketing Worker as `stacks/marketing.ts`); the Cloudflare accounts exist. Nothing is deployed on Cloudflare yet. `marketing-site.yml` now deploys the Worker through `stacks/marketing.ts`, with the Cloudflare token and a state-only AWS role (`githubMarketingDeployRoleArn`, secret `AWS_MARKETING_DEPLOY_ROLE_ARN`) from `<env>-web`. Still open: pull-request preview versions, retiring the CloudFront preview, the zone move, and custom hostnames for dev and staging (a custom domain must be in a zone of the Worker's own account, and the zone moves to the `prod` account).

### Problem

ADR-0013 moves compute, orchestration, storage, events, secrets and the web tier to Cloudflare and keeps AWS for KMS, the Object-Locked evidence and audit-export buckets, Bedrock, SES, IAM Roles Anywhere, CloudTrail and the Alchemy state tables. The Alchemy stacks declare only AWS, the account stack still builds a VPC and NAT, the marketing site deploys to S3 and CloudFront, and there are no Cloudflare accounts, tokens or GitHub secrets.

### Files to touch

| File                                                                                              | Action                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/alchemy/package.json`                                                                      | Add `@alchemy.run/cloudflare`, pinned to the same exact version as `@alchemy.run/aws` (2.0.0-beta.88 today)                                                                                                                     |
| `infra/alchemy/src/runtime.ts`                                                                    | Add the Cloudflare provider layer next to the AWS one: credentials from `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; offline runs use local state and no Cloudflare calls; state stays in the AWS state table (ADR-0012) |
| `infra/alchemy/src/config.ts`                                                                     | Add the Cloudflare account per AWS account (`nonprod`, `prod`), per-environment name prefixes, `pageConcurrencyByTier`, container instance types and max instances                                                              |
| `infra/alchemy/stacks/account.ts`                                                                 | Remove the VPC, subnets, NAT gateways, EIPs, route tables and endpoints; add the IAM Roles Anywhere trust anchor (our CA certificate)                                                                                           |
| `infra/alchemy/src/network.ts`                                                                    | Delete                                                                                                                                                                                                                          |
| `infra/alchemy/src/platform/roles-anywhere.ts`                                                    | Create: Roles Anywhere profiles and roles per workload (`pipeline`, `api`, `edge`), each limited to its KMS keys, evidence and audit buckets, Bedrock models and SES identity                                                   |
| `infra/alchemy/src/platform/r2.ts`                                                                | Create: buckets `incoming` (lifecycle: delete after 7 days), `originals`, `artifacts`, `pages` (delete after 7 days), per environment; CORS for browser uploads to `incoming`                                                   |
| `infra/alchemy/src/platform/marketing.ts`                                                         | Create: the marketing Worker with static assets, custom domains (`www` and apex in prod, `dev.` and `staging.` otherwise) and the `www` redirect rule; replaces the `StaticSite` construct                                      |
| `infra/alchemy/stacks/marketing-preview.ts`, `src/constructs/static-site.ts`, `viewer-request.ts` | Deleted (7 December 2026), with the CloudFront preview distribution, its bucket, the web-deploy role and the Terraform state                                                                                                    |
| `apps/marketing/public/_headers`                                                                  | Create: the security headers the CloudFront response headers policy set                                                                                                                                                         |
| `.github/workflows/marketing-site.yml`                                                            | Deploy with the Cloudflare token from `<env>-web`; a state-only AWS role replaces the web-deploy role (done); pull requests upload a preview version (open)                                                                     |
| `.github/workflows/infra-ci.yml`                                                                  | Pass the Cloudflare token and account id from `<env>-infrastructure` to manual deploys                                                                                                                                          |
| `infra/alchemy/README.md`, `infra/alchemy/GITHUB_OIDC_SETUP.md`                                   | Document the Cloudflare accounts, token scopes and rotation, the Roles Anywhere CA and its rotation, and local development with `alchemy dev`                                                                                   |
| `docker-compose.yml`, `Makefile`                                                                  | Replace the floci emulator with `alchemy dev` for the Cloudflare side and a local Postgres                                                                                                                                      |

The API, pipeline, database, keys and evidence resources are created by the specs that need them (Enterprise Spec 1, Pipeline Specs 3 to 5), in `infra/alchemy/src/platform/<area>.ts`.

### Owner steps

1. Create the Cloudflare `nonprod` and `prod` accounts (Workers Paid on each), enable two-factor sign-in for every member, and create one API token per GitHub environment scoped to that account's Workers, Containers, Workflows, R2, Queues, Hyperdrive, Secrets Store and DNS. Rotate every 90 days.
2. Move the `makepdfaccessible.com` zone from DNSimple to the `prod` Cloudflare account (the registrar can stay); copy every existing record first. Dev and staging hostnames are records in the same zone.
3. Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to each `<env>-infrastructure` and `<env>-web` GitHub environment.
4. Create the Roles Anywhere CA (an offline key pair; the certificate is the trust anchor) and store each workload's certificate and private key in Secrets Store.

### Acceptance criteria

1. `pnpm typecheck`, `pnpm test` and `pnpm plan:offline` pass with both providers and no cloud credentials.
2. An offline plan of the account stack contains no VPC, subnet, NAT gateway, EIP or endpoint.
3. The marketing site serves from the Worker in dev with the same routes, headers and redirects that the CloudFront preview served, and the axe and Lighthouse checks pass against it.
4. A Container in dev obtains AWS credentials through Roles Anywhere and can sign with the evidence key, and cannot use any other key.
5. No AWS IAM user or access key exists in any account.

---

## Suggested execution order

1. Spec 1 first — nothing else can be planned or applied until the root validates.
2. Spec 2 — trivial hygiene, do it in the same change.
3. Spec 3 — the marketing site needs its own bucket and distribution; it depends on the environment-aware domains so dev and prod can coexist.
4. Spec 4 — remote state and CI wiring; independent of Spec 3 but needed before any CI apply.
5. Spec 5 — the app and workflow; depends on Spec 3's outputs for the deploy target.
6. Spec 6 — only after the marketing site's free check is live, to avoid removing the only public demo.
7. Spec 7 — when the second account is created; it hardens what Specs 4 and 5 assume.
8. Spec 11 — before any platform resource is deployed: the Cloudflare accounts, tokens and zone move first, then the marketing Worker replaces the CloudFront preview, then the account stack drops its network.

After Specs 1 to 5 the repository had a valid Terraform root, a marketing site that built and deployed to S3 and CloudFront on AWS, per-environment state and variables, and a documented bootstrap for new accounts. After Spec 11 the marketing site and the platform's hosting are on Cloudflare, and AWS holds only the serverless slice that ADR-0013 keeps.
