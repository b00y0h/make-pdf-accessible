// Platform stack, deployed once per environment (dev, staging, prod), across AWS and Cloudflare
// (ADR-0013).
//
//   - GitHub Actions roles: deploy (Alchemy deploy), plan (read-only, for pull requests) and web
//     deploy (the marketing stack's state only)
//   - IAM Roles Anywhere roles and profiles for the Cloudflare workloads (pipeline, api, edge)
//   - R2 buckets: incoming, originals, artifacts, pages
//   - Evidence (ADR-0004): the KMS signing key and the Object Lock S3 bucket
//
// Later specs add the API, the remediate Workflow, Containers, Queues, Hyperdrive, the data keys
// and the audit-export bucket in src/platform/<area>.ts. The marketing site is its own stack
// (stacks/marketing.ts). Deploy:
//
//   pnpm alchemy deploy --config stacks/platform.ts --stage dev --profile pdf-dev
import * as AWS from "@alchemy.run/aws";
import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import {
  accountOf,
  domainsFor,
  ENVIRONMENTS,
  environmentFor,
  namePrefix,
  PROJECT,
} from "../src/config.ts";
import { githubTrustPolicy, roleSubjects } from "../src/github.ts";
import { EvidenceBucket } from "../src/platform/evidence.ts";
import { EvidenceSigningKey } from "../src/platform/kms.ts";
import { R2Buckets } from "../src/platform/r2.ts";
import { RolesAnywhereWorkloads } from "../src/platform/roles-anywhere.ts";
import {
  assertAccount,
  assertCloudflareAccount,
  cliStage,
  hybridStackOptions,
} from "../src/runtime.ts";
import { costTags } from "../src/tags.ts";

const initialEnv = ENVIRONMENTS[cliStage() as keyof typeof ENVIRONMENTS] ?? ENVIRONMENTS.dev;
const initialAccount = accountOf(initialEnv);

export default Alchemy.Stack(
  "Platform",
  hybridStackOptions({
    stateName: initialEnv.name,
    accountId: initialAccount.accountId,
    region: initialAccount.region,
  }),
  Effect.gen(function* () {
    const env = environmentFor(yield* Stage);
    const account = accountOf(env);
    yield* assertAccount(account.accountId);
    yield* assertCloudflareAccount(account.cloudflare.accountId, account.cloudflare.accountName);

    const prefix = namePrefix(env);
    const domains = domainsFor(env);
    const subjects = roleSubjects(env.name);
    const tags = (service: string, component: string, extra: Record<string, string> = {}) =>
      costTags(
        {
          environment: env.name,
          costCenter: env.costCenter,
          service,
          component,
          dataSensitivity: env.dataSensitivity,
        },
        { Project: PROJECT, ...extra },
      );
    const stateTable = `alchemy-state-${PROJECT}-${env.name}`;
    const stateTableArn = `arn:aws:dynamodb:${account.region}:${account.accountId}:table/${stateTable}`;

    // ---------------------------------------------------------------------------------------
    // GitHub Actions roles
    // ---------------------------------------------------------------------------------------

    // Deploy: creates and changes every resource this environment's stacks declare, so it is
    // broad. What keeps it safe is who can assume it: only jobs in the <env>-infrastructure
    // GitHub environment, which carries required reviewers and a main-only branch rule.
    const deployRole = yield* AWS.IAM.Role("GithubDeployRole", {
      roleName: `${prefix}-github-deploy-role`,
      description: `GitHub Actions role that runs alchemy deploy for ${env.name}`,
      assumeRolePolicyDocument: githubTrustPolicy(account.accountId, subjects.deploy),
      maxSessionDuration: "1 hour",
      managedPolicyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"],
      tags: tags("iam", "security", { WorkflowType: "infrastructure-deploy" }),
    });

    // What `alchemy plan` and `alchemy deploy` need from this environment's state: its own
    // DynamoDB table (reads, writes and the stage's short lease) and the table's KMS key. It
    // cannot reach another environment's state table.
    const stateAccess = {
      Version: "2012-10-17" as const,
      Statement: [
        {
          Sid: "EnvironmentStateTable",
          Effect: "Allow" as const,
          Action: [
            "dynamodb:DescribeTable",
            "dynamodb:GetItem",
            "dynamodb:BatchGetItem",
            "dynamodb:Query",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
            "dynamodb:DeleteItem",
          ],
          Resource: [stateTableArn],
        },
        {
          Sid: "EnvironmentStateKey",
          Effect: "Allow" as const,
          Action: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"],
          Resource: ["*"],
          Condition: {
            "ForAnyValue:StringEquals": {
              "kms:ResourceAliases": `alias/alchemy-state-${PROJECT}-${env.name}`,
            },
          },
        },
      ],
    };

    // Plan: read-only everywhere, plus this environment's state.
    const planRole = yield* AWS.IAM.Role("GithubPlanRole", {
      roleName: `${prefix}-github-plan-role`,
      description: `GitHub Actions role that runs alchemy plan for ${env.name}`,
      assumeRolePolicyDocument: githubTrustPolicy(account.accountId, subjects.plan),
      maxSessionDuration: "1 hour",
      managedPolicyArns: ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
      inlinePolicies: { "alchemy-state": stateAccess },
      tags: tags("iam", "security", { WorkflowType: "infrastructure-plan" }),
    });

    // Web deploy: marketing-site.yml deploys stacks/marketing.ts, whose resources are all on
    // Cloudflare (ADR-0013). AWS holds only the stack's state, so this role can do nothing but
    // read and write this environment's state table. Only jobs in <env>-web may assume it.
    const webDeployRole = yield* AWS.IAM.Role("GithubWebDeployRole", {
      roleName: `${prefix}-github-web-deploy-role`,
      description: `GitHub Actions role that deploys the ${env.name} marketing Worker (state only)`,
      assumeRolePolicyDocument: githubTrustPolicy(account.accountId, subjects.webDeploy),
      maxSessionDuration: "1 hour",
      inlinePolicies: { "alchemy-state": stateAccess },
      tags: tags("iam", "security", { WorkflowType: "web-deploy" }),
    });

    // ---------------------------------------------------------------------------------------
    // AWS slice: Roles Anywhere roles for the Cloudflare workloads (ADR-0013)
    // ---------------------------------------------------------------------------------------

    const workloads = yield* RolesAnywhereWorkloads(env, tags("iam", "security"));

    // ---------------------------------------------------------------------------------------
    // AWS slice: evidence packs (ADR-0004, Pipeline Spec 4)
    // ---------------------------------------------------------------------------------------

    const evidenceKey = yield* EvidenceSigningKey(env, tags("kms", "evidence"));
    const evidenceBucket = yield* EvidenceBucket(
      env,
      tags("s3", "evidence", { DataClassification: "compliance-record" }),
    );

    // ---------------------------------------------------------------------------------------
    // Cloudflare: object storage (ADR-0013)
    // ---------------------------------------------------------------------------------------

    const buckets = yield* R2Buckets(env);

    return {
      // GitHub secrets (see .github/workflows/SECRETS.md): AWS_INFRASTRUCTURE_CI_ROLE_ARN and
      // AWS_INFRASTRUCTURE_PLAN_ROLE_ARN on <env>-infrastructure, AWS_WEB_DEPLOY_ROLE_ARN on
      // <env>-web.
      githubDeployRoleArn: deployRole.roleArn,
      githubPlanRoleArn: planRole.roleArn,
      githubWebDeployRoleArn: webDeployRole.roleArn,
      // The credential helpers need the profile and role (and the account's trust anchor).
      rolesAnywhere: {
        pipeline: {
          roleArn: workloads.pipeline.role.roleArn,
          profileArn: workloads.pipeline.profile.profileArn,
        },
        api: { roleArn: workloads.api.role.roleArn, profileArn: workloads.api.profile.profileArn },
        edge: {
          roleArn: workloads.edge.role.roleArn,
          profileArn: workloads.edge.profile.profileArn,
        },
      },
      // The pipeline Container's EVIDENCE_BUCKET and EVIDENCE_KMS_KEY_ID.
      evidence: {
        bucket: evidenceBucket.bucketName,
        signingKeyArn: evidenceKey.key.keyArn,
        signingKeyAlias: evidenceKey.alias.aliasName,
        objectLockMode: env.evidenceObjectLockMode,
        retentionDays: env.evidenceRetentionDays,
      },
      r2Buckets: {
        incoming: buckets.incoming.bucketName,
        originals: buckets.originals.bucketName,
        artifacts: buckets.artifacts.bucketName,
        pages: buckets.pages.bucketName,
      },
      applicationUrls: {
        marketing: `https://${domains.root}`,
        dashboard: `https://${domains.dashboard}`,
        api: `https://${domains.api}`,
      },
    };
  }),
);
