# Infrastructure (Alchemy)

All infrastructure for Make PDF Accessible, on Cloudflare and AWS, written in TypeScript with
[Alchemy](https://alchemy.run) v2 (ADR-0012). The platform runs on Cloudflare with a small
serverless AWS slice and no VPC (ADR-0013). It replaced the Terraform under `infra/terraform`,
which stays in git history (last changed in commit `0b7493e`).

Nothing here is deployed by CI. Pull requests typecheck, unit-test and plan every stack against
a local AWS emulator and an offline stand-in for the Cloudflare API, which need no account and
cost nothing. Deploys are manual.

There is no DocumentDB, MongoDB, OpenSearch or DynamoDB application table. The system of record
is PostgreSQL on Neon (ADR-0006, ADR-0013), migrated by `services/db`; the old
`DOCUMENTDB_SETUP.md` was removed with the Mongo code (Enterprise Spec 2).

## Layout

| Path                        | What it is                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stacks/account.ts`         | Once per AWS account (stage `nonprod` or `prod`): GitHub OIDC provider and the IAM Roles Anywhere trust anchor. No VPC or NAT                                                                                                                                                                                                                                                                                       |
| `stacks/platform.ts`        | Once per environment (stage `dev`, `staging` or `prod`): GitHub deploy and plan roles, Roles Anywhere workload roles, R2 buckets                                                                                                                                                                                                                                                                                    |
| `stacks/marketing.ts`       | Once per environment: the marketing site on a Cloudflare Worker with static assets, from the `apps/marketing` export                                                                                                                                                                                                                                                                                                |
| `stacks/api.ts`             | Once per environment: the API's edge Worker (`workers/edge`), the `api` Container and the public R2 bucket (free PDF check, leads)                                                                                                                                                                                                                                                                                  |
| `stacks/zone.ts`            | Prod only: the makepdfaccessible.com zone's WAF custom rules that block vulnerability scanners (`src/platform/scanner-block.ts`)                                                                                                                                                                                                                                                                                    |
| `stacks/pipeline.ts`        | Once per environment: the jobs API Worker (`workers/pipeline`), its remediate and crawl Workflows, the pipeline and crawler Containers, Hyperdrive to Postgres and the job-events queue. Binds the platform's R2 buckets. Outside production also the customer dashboard (`dashboard/`, OpenNext), served on the pipeline Worker's origin: build it first with `pnpm --filter accesspdf-dashboard build:cloudflare` |
| `stacks/org.ts`             | Management account only (stage `org`), applied by hand: service control policies on the workload accounts and the organisation CloudTrail trail (`src/org.ts`; see "Organisation guardrails")                                                                                                                                                                                                                       |
| `src/config.ts`             | AWS and Cloudflare accounts, environments, domains, container sizing, AWS slice names. Committed: never put a secret here                                                                                                                                                                                                                                                                                           |
| `src/platform/`             | Resources the stacks compose: `r2.ts`, `roles-anywhere.ts`, `marketing.ts`, `api.ts`; later specs add the Workflow, Queues and keys                                                                                                                                                                                                                                                                                 |
| `src/constructs/`           | The security headers the marketing Worker sends                                                                                                                                                                                                                                                                                                                                                                     |
| `src/runtime.ts`            | Providers, state tables and the wrong-account guards (AWS and Cloudflare)                                                                                                                                                                                                                                                                                                                                           |
| `src/offline-cloudflare.ts` | Offline answers for the Cloudflare API: an empty account, writes refused                                                                                                                                                                                                                                                                                                                                            |
| `certs/`                    | Public Roles Anywhere CA certificates, one per AWS account                                                                                                                                                                                                                                                                                                                                                          |
| `test/`                     | Unit tests (vitest): config, domains, tags, OIDC trust, Roles Anywhere policies, R2 rules, security headers                                                                                                                                                                                                                                                                                                         |
| `scripts/plan-offline.sh`   | Plans every stack and stage against moto and the offline Cloudflare API                                                                                                                                                                                                                                                                                                                                             |

Accounts (ADR-0010, ADR-0013): the dev AWS account `403030570295` hosts dev and staging; the prod
AWS account `774697187580` hosts prod. Each is paired with a Cloudflare account, `nonprod` and
`prod`. Each environment keeps its state in its own DynamoDB table,
`alchemy-state-pdf-accessibility-<env>`; the account stack uses `alchemy-state-pdf-accessibility-account`.

## Setup

Node 24.11.1 or later and pnpm. This package is not part of the pnpm workspace, so install it on
its own:

```bash
cd infra/alchemy
pnpm install --ignore-workspace
pnpm typecheck && pnpm test
```

## Plan without AWS or Cloudflare

```bash
python3 -m pip install "moto[server]==5.2.6"
pnpm plan:offline
```

This starts a local AWS emulator (moto, with the shims in `scripts/offline_aws.py`), points the
stacks at it with fake credentials, answers every Cloudflare API request in process as an empty
account (`src/offline-cloudflare.ts`; writes are refused), and runs `alchemy plan` for `account`
(nonprod, prod), `platform` and `marketing` (dev, staging, prod).
The account plans use a throwaway Roles Anywhere CA, the marketing plans a fixture site
(`test/fixtures/marketing-site`), and the script fails if an account plan contains any network
resource. State goes to `.alchemy/` and is removed afterwards. CI runs the same script.

If a new Cloudflare resource fails the offline plan with a "not found" error, its service uses
another "not found" code than 10006: add it to `NOT_FOUND_CODES` in `src/offline-cloudflare.ts`.

If a new resource type fails the offline plan with "The ... action has not been implemented",
moto lacks a read call the plan's adoption check makes: add an empty answer for it to
`scripts/offline_aws.py`.

## Run locally

`alchemy dev` runs Cloudflare resources on the real Workers runtime (workerd) and needs Docker.
Because this package also loads the AWS provider, `alchemy dev` also starts the floci AWS
emulator, even for the marketing stack:

```bash
pnpm --filter mpa-marketing build                     # from the repository root
pnpm alchemy dev --config stacks/marketing.ts --stage dev_$USER
```

For the AWS side, `alchemy dev` runs a stack on your machine against Alchemy's floci emulator in Docker
(`alchemy-floci` on `localhost:4566`): Lambda and ECS run as real containers, and S3, DynamoDB,
RDS (with the Data API), Step Functions, EventBridge, Scheduler, SQS, SNS, KMS, Secrets Manager,
Cognito, API Gateway and CloudFront are emulated. Bedrock and Textract are only stubbed by the
emulator, so model and OCR quality need a real account. Anything marked `Alchemy.remote()` runs in
a real account under your personal stage.

## Deploy

Deploys cost little: no stack has a VPC, NAT gateway or always-on server. Sign in with an
administrator profile for the target AWS account and its Cloudflare account first
(`alchemy profile create pdf-dev`, then `alchemy profile edit --profile pdf-dev --add AWS` and
`--add Cloudflare`). In CI, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` replace the
Cloudflare profile.

Order for a new account:

1. State table: `pnpm alchemy state bootstrap --backend aws --profile pdf-dev` (once per account;
   the first deploy also creates it).
2. Account layer: `pnpm alchemy deploy --config stacks/account.ts --stage nonprod --profile pdf-dev`.
   It creates the OIDC provider, and the Roles Anywhere trust anchor once
   `certs/roles-anywhere-ca-nonprod.pem` exists.
3. Platform: `pnpm alchemy deploy --config stacks/platform.ts --stage dev --profile pdf-dev`, then
   `staging`. For staging, `scripts/setup-stage.sh staging` does this and sets every secret
   Infrastructure CI needs on `staging-infrastructure` (deploy and plan role ARNs, the Neon
   migrator URL, Cloudflare, optional Stripe test keys), then prints the Roles Anywhere profile
   ids to record in `ROLES_ANYWHERE_PROFILE_IDS`.
4. Marketing site: build it (`pnpm --filter mpa-marketing build` at the repository root), then
   `pnpm alchemy deploy --config stacks/marketing.ts --stage dev --profile pdf-dev`. Its custom
   domain needs the zone on Cloudflare (below).
5. API: `(cd ../../workers/edge && pnpm install --ignore-workspace)`, then
   `pnpm alchemy deploy --config stacks/api.ts --stage dev --profile pdf-dev`. It builds the
   Container image with Docker, so Docker must be running. In CI: Infrastructure CI, stack `api`.
   Then redeploy the marketing site, whose CSP and API base URL point at it.
6. Pipeline: in CI, Infrastructure CI with stack `pipeline`. Before Alchemy runs, the workflow
   migrates the database (`mpa-db deploy`, from `DATABASE_MIGRATOR_URL` on the environment), sets
   the `app_rw` password and exports `DATABASE_APP_URL` (Hyperdrive) and `DATABASE_APP_POOLED_URL`
   (the crawler) with `mpa-db app-env`; the password is derived from the migrator's, so no other
   secret is stored. After a dev or staging deploy it crawls the marketing site and remediates a
   one-page PDF as the `ci-smoke` tenant (`scripts/smoke-pipeline.mjs`). The optional input
   `test_api_key_sha256` creates or updates the `dev-test` tenant (Team plan) with an API key
   whose SHA-256 it is: generate the key locally and pass only its hash, since the repository is
   public. By hand, with `DATABASE_MIGRATOR_URL` exported: `mpa-db deploy`,
   `GITHUB_ENV=/tmp/app.env mpa-db app-env`, `set -a; . /tmp/app.env; set +a`, then
   `pnpm alchemy deploy --config stacks/pipeline.ts --stage dev`. Validation, signed evidence and
   Bedrock alt text are off on deployed stages until their AWS slice is live (`pipelineVars`).
7. Prod: the same with `--stage prod` and the `pdf-prod` profile.

Every stack refuses AWS credentials for another account than its stage belongs to, and, once the
Cloudflare account ids are recorded in `src/config.ts` (`cloudflare.accountId`), Cloudflare
credentials for another Cloudflare account.

### Cloudflare accounts and tokens (owner steps, Deployment Spec 11)

1. The Cloudflare `nonprod` (`8bdf17844823b3a670768deba26d5021`) and `prod`
   (`d752af9db393a2e9fac43f60af3edcf8`) accounts exist and are recorded in `src/config.ts`. Put
   each on Workers Paid, enable R2, and require two-factor sign-in for every member.
2. Create one API token per GitHub environment (`<env>-infrastructure`, `<env>-web`), scoped to
   that environment's account: Workers Scripts, Workers R2 Storage, Containers, Queues,
   Hyperdrive and Secrets Store (Edit), Account API Tokens (Edit: the api stack mints the
   bucket-scoped R2 token its Container uses), Account Settings (Read); in `prod` also, on the zone, Zone
   (Read), DNS, Workers Routes, Dynamic URL Redirects and Zone WAF (Edit). Zone WAF is for the
   `zone` stack's scanner-blocking rules, so only `prod-infrastructure`'s token needs it.
   Rotate them every 90 days; they are the only long-lived deploy credentials (ADR-0013).
3. Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to each of those GitHub environments.
4. Move the `makepdfaccessible.com` zone from DNSimple to the `prod` Cloudflare account (the
   registrar can stay): copy every record first.

### IAM Roles Anywhere CA (owner step)

Cloudflare Workers and Containers get AWS credentials through IAM Roles Anywhere: each workload
holds a certificate from our own CA and exchanges it for its role (`platform` outputs
`rolesAnywhere`). There is one CA per AWS account (`nonprod` for dev and staging, `prod`), and no
AWS Private CA: the CA is a key pair kept offline. `scripts/roles-anywhere-ca.sh` does every step
on the owner's machine; it needs OpenSSL 3 (`brew install openssl@3`; macOS's own LibreSSL will
not do) and `jq`.

1. **Create the CA**, once per account. The key is written to a directory outside this
   repository (the script refuses a path inside it) and kept in a password manager; the
   commands below use Bitwarden's CLI (`brew install bitwarden-cli`):

   ```bash
   mkdir -m 700 ~/ra-ca-tmp
   scripts/roles-anywhere-ca.sh ca nonprod ~/ra-ca-tmp
   scripts/roles-anywhere-ca.sh ca prod ~/ra-ca-tmp

   export BW_SESSION=$(bw unlock --raw)
   for account in nonprod prod; do
     bw get template item \
       | jq --rawfile key ~/ra-ca-tmp/roles-anywhere-ca-$account.key \
           --arg name "Roles Anywhere CA key ($account)" \
           '.type = 2 | .secureNote = {type: 0} | .name = $name | .notes = $key' \
       | bw encode | bw create item >/dev/null
   done
   ```

   Each encrypted key is the notes text of its own secure note (attachments need Bitwarden
   Premium). The script asks for a passphrase that encrypts each key; add it to the same note
   in the Bitwarden app as a hidden field. The certificate is P-384, valid five years, CN `pdf-accessibility-<account>
roles-anywhere-ca` (every workload role checks this CN), written to
   `certs/roles-anywhere-ca-<account>.pem`. Keep `~/ra-ca-tmp` until step 4, then
   `rm -rf ~/ra-ca-tmp`.

2. **Commit the `.pem`** (public) in a pull request. Nothing else from step 1 goes in git.

3. **Deploy the account stack** (Infrastructure CI, stack `account`, or
   `pnpm alchemy deploy --config stacks/account.ts --stage nonprod --profile pdf-dev`). It turns
   the certificate into the account's trust anchor, which warns 30 days before the CA expires.
   The `platform` stack already has the workload roles and profiles.

4. **Issue the workload certificates** for each environment:

   ```bash
   npx wrangler login    # once; or export CLOUDFLARE_API_TOKEN with Secrets Store Write
   scripts/roles-anywhere-ca.sh issue dev ~/ra-ca-tmp/roles-anywhere-ca-nonprod.key
   scripts/roles-anywhere-ca.sh issue staging ~/ra-ca-tmp/roles-anywhere-ca-nonprod.key
   scripts/roles-anywhere-ca.sh issue prod ~/ra-ca-tmp/roles-anywhere-ca-prod.key
   ```

   Without `CLOUDFLARE_API_TOKEN`, the script uses your Wrangler login (`wrangler auth token`),
   which reaches both Cloudflare accounts, so no API token is needed.
   Each workload (`pipeline`, `api`, `edge`) gets a P-256 key and a 90-day certificate with the
   CN `pdf-accessibility-<env>-<workload>`, the only subject its role accepts. The script stores
   both in the account's Cloudflare Secrets Store as
   `pdf-accessibility-<env>-<workload>-roles-anywhere-cert` and `...-key` (it creates the store
   if there is none, and replaces values that exist), then deletes its temporary files. Dev and
   staging share the nonprod store; the names keep them apart. `ISSUE_OUT_DIR=<dir>` writes the
   files to a directory instead, for a dry run.

5. **Reissue every 90 days**, unless automatic renewal (below) is set up: fetch the key back,
   run step 4 again, and delete it. Secrets
   Store keeps the names, so nothing else changes.

   ```bash
   export BW_SESSION=$(bw unlock --raw) && bw sync
   mkdir -m 700 ~/ra-ca-tmp
   bw get notes "Roles Anywhere CA key (nonprod)" > ~/ra-ca-tmp/roles-anywhere-ca-nonprod.key
   bw get notes "Roles Anywhere CA key (prod)" > ~/ra-ca-tmp/roles-anywhere-ca-prod.key
   # step 4 for dev, staging (nonprod key) and prod (prod key), then:
   rm -rf ~/ra-ca-tmp
   ```

### Automatic renewal

The `roles-anywhere-renew` workflow reissues every workload certificate on the 1st of each month
(and on demand), so they never come within 60 days of expiring and nobody has to remember. It
signs them with the account's **issuing CA**, a second CA whose key is a GitHub secret. The
issuing CA is its own trust anchor (`rolesAnywhereIssuingTrustAnchorArn`, the one workloads
use), and the workload roles accept certificates from either CA. The offline CA stays the
break-glass way to issue by hand with step 4. A failed run emails the workflow's owner.

One-time setup, per account (needs `gh auth login` with access to the repository):

```bash
scripts/roles-anywhere-ca.sh issuing-ca nonprod   # sets the key on dev- and staging-infrastructure
scripts/roles-anywhere-ca.sh issuing-ca prod      # sets the key on prod-infrastructure
```

Each run writes `certs/roles-anywhere-issuing-ca-<account>.pem` (P-256, two years) and puts the
key straight into the GitHub secret `ROLES_ANYWHERE_ISSUING_CA_KEY`; the key is never left on
disk. Commit both `.pem` files, deploy the `account` stack (dev, then prod) to create the
issuing trust anchors, then run the workflow once by hand. The workflow uses each
`<env>-infrastructure` environment's `CLOUDFLARE_API_TOKEN`, which needs Secrets Store Edit.

Every two years (the trust anchor warns 45 days ahead), rotate the issuing CA:
`ROTATE=1 scripts/roles-anywhere-ca.sh issuing-ca <account>`, commit, deploy the `account`
stack, and run the workflow straight away. Certificates from the old issuing CA stop working
when the deploy replaces its certificate, so do the three steps together.

To rotate the CA, add the new certificate next to the old one in the same `.pem` (a bundle),
deploy the account stack, reissue the workload certificates, then remove the old one.

### How workloads use the certificates

The pipeline Worker binds its environment's `pipeline` certificate and key from the Secrets Store
(`pipelineAwsBindings` in `src/platform/pipeline.ts`) and passes them, with the issuing trust
anchor, profile and role ARNs, to the pipeline Container, where `aws_signing_helper` (baked into
the image) trades them for one-hour credentials. Nothing else holds an AWS key. A Container
picks up a renewed certificate when it next starts (it sleeps after 5 idle minutes).

An environment gets these bindings only once its Roles Anywhere profile ids are in
`ROLES_ANYWHERE_PROFILE_IDS` (`src/config.ts`): copy them from the `rolesAnywhere` output of its
first `platform` deploy. Outside prod, `GET /v1/diag/aws` on the pipeline Worker (any API key
with `jobs:read`) asks the Container for its AWS identity and should answer with the
`<prefix>-pipeline-workload` role.

### GitHub secrets from stack outputs

| Output (`platform` stack) | Secret or variable                 | Where                  |
| ------------------------- | ---------------------------------- | ---------------------- |
| `githubDeployRoleArn`     | `AWS_INFRASTRUCTURE_CI_ROLE_ARN`   | `<env>-infrastructure` |
| `githubPlanRoleArn`       | `AWS_INFRASTRUCTURE_PLAN_ROLE_ARN` | `<env>-infrastructure` |

The deploy role trusts only the `<env>-infrastructure` GitHub environment, so give that
environment required reviewers and a `main`-only branch rule. The plan role trusts `main`, and in
dev also `develop` and pull requests; it is read-only apart from its environment's state table.

### DNS

The `makepdfaccessible.com` zone moves from DNSimple to the `prod` Cloudflare account (step 4
above). The marketing stack attaches the apex (and the `www` redirect) to the prod Worker as
Cloudflare custom domains, which create their own DNS records and certificates. A custom domain
must be in a zone of the Worker's own account, so dev and staging serve on their `workers.dev`
address until they have a zone in the `nonprod` account. Until the zone moves, the live CloudFront
preview keeps its DNSimple records.

## Organisation guardrails (management account)

`stacks/org.ts` (stage `org`) puts three service control policies on the dev and prod accounts and
creates an organisation CloudTrail trail (ADR-0010, AWS Deployment Spec 7). The policies live in
`src/org.ts`:

- **No IAM users:** `iam:CreateUser`, `CreateAccessKey`, `CreateLoginProfile` and
  `UpdateLoginProfile` are refused for everyone.
- **No public S3:** public ACLs are refused, and only `OrganizationAccountAccessRole` or an
  Identity Center administrator may remove a public access block.
- **US regions only:** anything outside us-east-1, us-east-2 and us-west-2 is refused (the last
  two because Bedrock's `us.` inference profiles may route there), except global services and
  the same two exempt principals.

The trail is multi-region with log file validation, and writes to
`pdf-accessibility-org-trail-<management account id>` in the management account, kept 400 days,
until a security account exists. SCPs never apply to the management account itself.

CI never deploys it. From a terminal signed in to the management account:

```bash
export ORG_MANAGEMENT_ACCOUNT_ID=<id>   # aws sts get-caller-identity --profile <management>
pnpm alchemy plan   --config stacks/org.ts --stage org --profile <management>
pnpm alchemy deploy --config stacks/org.ts --stage org --profile <management>
```

Once it is applied, turn on the account-wide S3 public access block in each workload account as
an Identity Center administrator (the policy then stops anyone else from changing it):

```bash
aws s3control put-public-access-block --account-id <account id> --profile <account> \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

## Container sizes

`containers` in `src/config.ts` sizes each Cloudflare Container class. The `pipeline` class
must stay `standard-1` (1/2 vCPU, 4 GiB memory, 8 GB disk) or larger: its image carries
Docling's layout models (about 1.2 GB in all) because the in-house engine's default `hybrid`
layout uses them, and the server peaks at about 1.2 GiB of memory while it tags pages, which
leaves room for large pages. `lite` and `basic` (256 MiB and 1 GiB) would run out of memory. `workers/pipeline/wrangler.jsonc` sets the same
`instance_type` for local `--containers` runs. What this costs per page is in
[docs/INHOUSE-ENGINE.md](../../docs/INHOUSE-ENGINE.md#memory-and-cost).

## What Terraform left behind

The Terraform-era marketing preview (its CloudFront distribution, origin access control,
function, headers policy, bucket and deploy role) and the Terraform state buckets and lock
tables were deleted from the dev account on 7 December 2026, once the marketing Worker served
dev. The GitHub OIDC provider was not touched.

## Upgrading Alchemy

`alchemy`, `@alchemy.run/aws` and `effect` are pinned to exact versions because v2 is a beta.
Bump them together in one pull request, read the release notes, and make sure `pnpm typecheck`,
`pnpm test` and `pnpm plan:offline` pass.
