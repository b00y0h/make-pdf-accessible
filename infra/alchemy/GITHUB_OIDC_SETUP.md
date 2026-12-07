# GitHub Actions OIDC roles and secrets

GitHub Actions reaches AWS through OpenID Connect: no long-lived keys. The account stack
(`stacks/account.ts`) creates the OIDC provider once per AWS account, and the platform stack
(`stacks/platform.ts`) creates each environment's roles. Trusted subjects are set per role in
`roleSubjects` in `src/github.ts`, and unit-tested in `test/github.test.ts`.

## How GitHub picks a secret

- A job that declares no `environment:` reads only repository secrets.
- A job that declares an environment reads that environment's secret first and falls back to the
  repository secret with the same name.
- A job that declares an environment presents `environment:<name>` to AWS as its OIDC subject
  instead of its branch, so the role it assumes must trust that environment.

GitHub rejects secret names that start with `GITHUB_`, so the role secrets use the `AWS_` prefix.

## Roles the platform stack creates

| Role (`<prefix>` is `pdf-accessibility-<env>`) | Output                         | Trusts                                                                    | Can do                                                    |
| ---------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------- |
| `<prefix>-github-deploy-role`                  | `githubDeployRoleArn`          | `environment:<env>-infrastructure`                                        | `alchemy deploy` (administrator, one-hour sessions)       |
| `<prefix>-github-plan-role`                    | `githubPlanRoleArn`            | `environment:<env>-infrastructure` and `main`; dev also `develop` and PRs | Read-only, plus its own environment's state table and key |
| `<prefix>-github-web-deploy-role`              | `githubWebDeployRoleArn`       | `environment:<env>-web`                                                   | Publish the marketing site and invalidate its CloudFront  |
| `<prefix>-github-marketing-deploy-role`        | `githubMarketingDeployRoleArn` | `environment:<env>-web`                                                   | Its own environment's Alchemy state, nothing else         |

Because the deploy role is broad, who can use it is decided by the `<env>-infrastructure` GitHub
environment: give it required reviewers and a `main`-only deployment branch rule.

The marketing-deploy role exists because `marketing-site.yml` deploys `stacks/marketing.ts`, whose
resources are all on Cloudflare (ADR-0013) but whose Alchemy state is in the environment's
DynamoDB table, overflow bucket and key (`stateAccessPolicy` in `src/state.ts`). It has its own
secret, `AWS_MARKETING_DEPLOY_ROLE_ARN`, because `web-ci.yml` and `rollback.yml` still read
`AWS_WEB_DEPLOY_ROLE_ARN` from the same environments for S3 and CloudFront. The Cloudflare side is reached with `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` on the same `<env>-web` environment.

## Secrets

| Secret                             | Read by                                                                       | Where to set it                             | Value                                                |
| ---------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------- |
| `AWS_INFRASTRUCTURE_CI_ROLE_ARN`   | `infra-ci.yml` `aws` job (deploy); `rollback.yml` `rollback-infrastructure`   | Each `<env>-infrastructure`                 | `githubDeployRoleArn`                                |
| `AWS_INFRASTRUCTURE_PLAN_ROLE_ARN` | `infra-ci.yml` `aws` job (plan)                                               | Each `<env>-infrastructure`                 | `githubPlanRoleArn`                                  |
| `AWS_WEB_DEPLOY_ROLE_ARN`          | `web-ci.yml` `deploy`; `rollback.yml` `rollback-web`                          | Each `<env>-web`                            | `githubWebDeployRoleArn`                             |
| `AWS_LAMBDA_DEPLOY_ROLE_ARN`       | `build-and-deploy-lambda.yml`; `rollback.yml` `rollback-lambda-functions`     | Repository                                  | Not defined yet (below)                              |
| `AWS_API_DEPLOY_ROLE_ARN`          | `api-ci.yml`; `rollback.yml` `rollback-api`                                   | Repository, and each `<env>-api`            | Not defined yet (below)                              |
| `AWS_MARKETING_DEPLOY_ROLE_ARN`    | `marketing-site.yml` `deploy`                                                 | Each `<env>-web`                            | `githubMarketingDeployRoleArn`                       |
| `CLOUDFLARE_API_TOKEN`             | `marketing-site.yml` `deploy`; `infra-ci.yml` `aws` job (platform, marketing) | Each `<env>-web` and `<env>-infrastructure` | That Cloudflare account's token (README, Cloudflare) |
| `CLOUDFLARE_ACCOUNT_ID`            | The same jobs                                                                 | Each `<env>-web` and `<env>-infrastructure` | `cloudflare.accountId` in `src/config.ts`            |
| `AWS_REGION`                       | `web-ci.yml` and `marketing-site.yml` (fall back to `us-east-1`)              | Repository                                  | `us-east-1`                                          |

Pull requests and pushes to `main` need none of these: Infrastructure CI plans them offline.

The Lambda and API deploy roles belonged to the Terraform platform root, which was never applied
and was not ported (ADR-0012). They come back with the stacks that create those Lambda functions
and the API, in the build-order step that needs them.

```bash
# After deploying the platform stack for dev:
gh secret set AWS_INFRASTRUCTURE_CI_ROLE_ARN   --env dev-infrastructure --body "<githubDeployRoleArn>"
gh secret set AWS_INFRASTRUCTURE_PLAN_ROLE_ARN --env dev-infrastructure --body "<githubPlanRoleArn>"
gh secret set AWS_WEB_DEPLOY_ROLE_ARN          --env dev-web            --body "<githubWebDeployRoleArn>"
gh secret set AWS_MARKETING_DEPLOY_ROLE_ARN    --env dev-web            --body "<githubMarketingDeployRoleArn>"
gh secret set CLOUDFLARE_API_TOKEN             --env dev-web            # paste the token when asked
gh secret set CLOUDFLARE_ACCOUNT_ID            --env dev-web            --body "8bdf17844823b3a670768deba26d5021"
```

## Changing a role

Edit `stacks/platform.ts` (permissions) or `roleSubjects` in `src/github.ts` (who may assume it),
run `pnpm test` and `pnpm plan:offline`, then deploy the platform stack for each environment.
