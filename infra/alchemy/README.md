# Infrastructure (Alchemy)

All AWS infrastructure for Make PDF Accessible, written in TypeScript with
[Alchemy](https://alchemy.run) v2 (ADR-0012). It replaced the Terraform under `infra/terraform`,
which stays in git history (last changed in commit `0b7493e`).

Nothing here is deployed by CI. Pull requests typecheck, unit-test and plan every stack against
a local AWS emulator, which needs no AWS account and costs nothing. Deploys are manual.

## Layout

| Path                            | What it is                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stacks/account.ts`             | Once per AWS account (stage `nonprod` or `prod`): GitHub OIDC provider, platform VPC, subnets, NAT, gateway and interface endpoints              |
| `stacks/platform.ts`            | Once per environment (stage `dev`, `staging` or `prod`): GitHub deploy, plan and web-deploy roles; marketing site with certificate, logs and WAF |
| `stacks/marketing-preview.ts`   | Stage `dev`: the marketing site on its CloudFront address with its deploy role (live today, created by Terraform)                                |
| `src/config.ts`                 | Accounts, environments and domains (what the `*.tfvars` files held). Committed: never put a secret here                                          |
| `src/constructs/static-site.ts` | Private bucket, CloudFront with OAC, security headers and the viewer-request function (the Terraform `static-site` module)                       |
| `src/runtime.ts`                | Providers, state tables and the wrong-account guard                                                                                              |
| `src/platform/` (to come)       | Where build-order steps add resources (Aurora, KMS, evidence bucket, pipeline), composed by `stacks/platform.ts`                                 |
| `test/`                         | Unit tests (vitest): domains, subnets, tags, OIDC trust, CSP and the viewer-request function run against sample requests                         |
| `scripts/plan-offline.sh`       | Plans every stack and stage against moto                                                                                                         |

Accounts (ADR-0010): the dev account `403030570295` hosts dev and staging; the prod account
`774697187580` hosts prod. Each environment keeps its state in its own DynamoDB table,
`alchemy-state-pdf-accessibility-<env>`; the account stack uses `alchemy-state-pdf-accessibility-account`.

## Setup

Node 24.11.1 or later and pnpm. This package is not part of the pnpm workspace, so install it on
its own:

```bash
cd infra/alchemy
pnpm install --ignore-workspace
pnpm typecheck && pnpm test
```

## Plan without AWS

```bash
python3 -m pip install "moto[server]==5.2.6"
pnpm plan:offline
```

This starts a local AWS emulator (moto, with the shims in `scripts/offline_aws.py`), points the
stacks at it with fake credentials, and runs `alchemy plan` for `account` (nonprod, prod),
`platform` (dev, staging, prod) and `marketing-preview` (dev). State goes to `.alchemy/` and is
removed afterwards. CI runs the same script.

If a new resource type fails the offline plan with "The ... action has not been implemented",
moto lacks a read call the plan's adoption check makes: add an empty answer for it to
`scripts/offline_aws.py`.

## Run locally

`alchemy dev` runs a stack on your machine against Alchemy's floci emulator in Docker
(`alchemy-floci` on `localhost:4566`): Lambda and ECS run as real containers, and S3, DynamoDB,
RDS (with the Data API), Step Functions, EventBridge, Scheduler, SQS, SNS, KMS, Secrets Manager,
Cognito, API Gateway and CloudFront are emulated. Bedrock and Textract are only stubbed by the
emulator, so model and OCR quality need a real account. Anything marked `Alchemy.remote()` runs in
a real account under your personal stage.

## Deploy

Deploys cost money (the NAT gateway alone is about $35 a month per gateway), so deploy only when a
step needs it. Sign in with an administrator profile for the target account first
(`alchemy profile create pdf-dev`, then `alchemy profile edit --profile pdf-dev --add AWS`).

Order for a new account:

1. State table: `pnpm alchemy state bootstrap --backend aws --profile pdf-dev` (once per account;
   the first deploy also creates it).
2. Account layer: `pnpm alchemy deploy --config stacks/account.ts --stage nonprod --profile pdf-dev`.
   It is the only stack with a VPC; the platform stack needs only its OIDC provider.
3. Platform: `pnpm alchemy deploy --config stacks/platform.ts --stage dev --profile pdf-dev`, then
   `staging`. The ACM certificate waits for its DNS validation records (see DNS below).
4. Prod: the same with `--stage prod` and the `pdf-prod` profile.

Every stack refuses to run with credentials for another account than its stage belongs to.

### GitHub secrets from stack outputs

| Output (`platform` stack)     | Secret or variable                                | Where                  |
| ----------------------------- | ------------------------------------------------- | ---------------------- |
| `githubDeployRoleArn`         | `AWS_INFRASTRUCTURE_CI_ROLE_ARN`                  | `<env>-infrastructure` |
| `githubPlanRoleArn`           | `AWS_INFRASTRUCTURE_PLAN_ROLE_ARN`                | `<env>-infrastructure` |
| `githubWebDeployRoleArn`      | `AWS_WEB_DEPLOY_ROLE_ARN`                         | `<env>-web`            |
| `marketingSiteBucket`         | `MARKETING_S3_BUCKET` (variable)                  | `<env>-web`            |
| `marketingSiteDistributionId` | `MARKETING_CLOUDFRONT_DISTRIBUTION_ID` (variable) | `<env>-web`            |

The deploy role trusts only the `<env>-infrastructure` GitHub environment, so give that
environment required reviewers and a `main`-only branch rule. The plan role trusts `main`, and in
dev also `develop` and pull requests; it is read-only apart from its environment's state table.

### DNS (DNSimple)

DNS stays at DNSimple, so nothing here writes DNS records. On the first platform deploy the ACM
certificate (`makepdfaccessible.com` and `*.makepdfaccessible.com`, us-east-1) prints its
validation CNAMEs and waits; add them in DNSimple and the deploy continues. Then point each
marketing alias at `marketingSiteDistributionDomain` (ALIAS for the apex, CNAME otherwise).

## Adopting what Terraform created

Terraform created these in the dev account, and they are live: the GitHub OIDC provider, the
marketing-preview bucket `pdf-accessibility-dev-marketing-site-403030570295`, its CloudFront
distribution, origin access control, function and headers policy, and the role
`pdf-accessibility-dev-marketing-preview-deploy`. To bring them under Alchemy without downtime:

1. `pnpm alchemy plan --config stacks/marketing-preview.ts --stage dev --adopt --profile pdf-dev`
   and the same for `stacks/account.ts --stage nonprod`. Named resources (bucket, role, OIDC
   provider, OAC, function, headers policy) show as adopted. The CloudFront distribution has no
   name to match, so it shows as a create.
2. `pnpm alchemy deploy` with the same arguments. Alchemy creates a new distribution for the
   preview; set `MARKETING_CLOUDFRONT_DISTRIBUTION_ID` on `dev-web` to the new
   `marketingSiteDistributionId`, re-run the marketing-site workflow, then disable and delete the
   old distribution in the console.
3. The account stack also creates the VPC and NAT gateway, which Terraform never applied. To adopt
   only the OIDC provider without paying for NAT yet, deploy with `--include GithubOidc`.
4. When nothing reads them any more, empty and delete the Terraform state buckets
   (`pdf-accessibility-terraform-state-{dev,staging}`, Object Lock in governance mode) and lock
   tables (`pdf-accessibility-terraform-locks-{dev,staging}`).

## Upgrading Alchemy

`alchemy`, `@alchemy.run/aws` and `effect` are pinned to exact versions because v2 is a beta.
Bump them together in one pull request, read the release notes, and make sure `pnpm typecheck`,
`pnpm test` and `pnpm plan:offline` pass.
