// Platform stack, deployed once per environment (dev, staging, prod). Ported from the parts of
// the Terraform platform root (infra/terraform/*.tf) that the ratified ADRs keep; see ADR-0012
// for what was not ported and which build step adds it back.
//
//   - GitHub Actions roles: deploy (Alchemy deploy), plan (read-only, for pull requests) and web
//     deploy (marketing site publish)
//   - the marketing site on its custom domain (ADR-0009): ACM certificate validated through
//     DNSimple, static site, CloudFront log bucket and the CloudFront WAF
//
// It needs only the account stack's OIDC provider, not its network, so it can be deployed before
// anything that costs money every hour. Deploy:
//
//   pnpm alchemy deploy --config stacks/platform.ts --stage dev --profile pdf-dev
import * as AWS from "@alchemy.run/aws";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import {
  accountOf,
  domainsFor,
  ENVIRONMENTS,
  environmentFor,
  namePrefix,
  PROJECT,
  ROOT_DOMAIN,
} from "../src/config.ts";
import { StaticSite } from "../src/constructs/static-site.ts";
import { githubTrustPolicy, roleSubjects } from "../src/github.ts";
import { assertAccount, cliStage, stackOptions } from "../src/runtime.ts";
import { costTags } from "../src/tags.ts";

const initialEnv = ENVIRONMENTS[cliStage() as keyof typeof ENVIRONMENTS] ?? ENVIRONMENTS.dev;
const initialAccount = accountOf(initialEnv);

export default Alchemy.Stack(
  "Platform",
  stackOptions({
    stateName: initialEnv.name,
    accountId: initialAccount.accountId,
    region: initialAccount.region,
  }),
  Effect.gen(function* () {
    const env = environmentFor(yield* Stage);
    const account = accountOf(env);
    yield* assertAccount(account.accountId);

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

    // Plan: read-only everywhere, plus what `alchemy plan` needs from this environment's state:
    // its own DynamoDB table (plans read state and take the stage's short lease) and the
    // table's KMS key. It cannot reach another environment's state table.
    const planRole = yield* AWS.IAM.Role("GithubPlanRole", {
      roleName: `${prefix}-github-plan-role`,
      description: `GitHub Actions role that runs alchemy plan for ${env.name}`,
      assumeRolePolicyDocument: githubTrustPolicy(account.accountId, subjects.plan),
      maxSessionDuration: "1 hour",
      managedPolicyArns: ["arn:aws:iam::aws:policy/ReadOnlyAccess"],
      inlinePolicies: {
        "alchemy-state": {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "EnvironmentStateTable",
              Effect: "Allow",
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
              Effect: "Allow",
              Action: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"],
              Resource: ["*"],
              Condition: {
                "ForAnyValue:StringEquals": {
                  "kms:ResourceAliases": `alias/alchemy-state-${PROJECT}-${env.name}`,
                },
              },
            },
          ],
        },
      },
      tags: tags("iam", "security", { WorkflowType: "infrastructure-plan" }),
    });

    // ---------------------------------------------------------------------------------------
    // Marketing site (ADR-0009)
    // ---------------------------------------------------------------------------------------

    // One certificate for the root and every subdomain any environment uses. CloudFront needs it
    // in us-east-1. DNS is at DNSimple, so validation is "external": the deploy prints the CNAME
    // records and waits until they exist (DNS section of infra/alchemy/README.md).
    const certificate = yield* AWS.ACM.Certificate("Certificate", {
      domainName: ROOT_DOMAIN,
      subjectAlternativeNames: [`*.${ROOT_DOMAIN}`],
      validationMethod: "DNS",
      dnsValidation: "external",
      region: "us-east-1",
      tags: tags("acm", "networking", { Name: `${prefix}-certificate` }),
    });
    const validation = yield* AWS.ACM.CertificateValidation("CertificateValidation", {
      certificateArn: certificate.certificateArn,
    });

    // CloudFront standard logs need a bucket with ACLs enabled (ObjectWriter ownership).
    const logs = yield* AWS.S3.Bucket("CloudFrontLogs", {
      bucketName: `${prefix}-cloudfront-logs-${account.accountId}`,
      objectOwnership: "BucketOwnerPreferred",
      acl: "private",
      encryption: { sseAlgorithm: "AES256" },
      publicAccessBlock: {
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
      },
      lifecycleRules: [
        {
          ID: "delete_old_logs",
          Status: "Enabled",
          Filter: { Prefix: "" },
          Expiration: { Days: 90 },
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
        },
      ],
      tags: tags("s3", "storage", {
        Name: `${prefix}-cloudfront-logs`,
        Purpose: "Store CloudFront access logs",
      }),
    });

    const visibility = (metricName: string) => ({
      CloudWatchMetricsEnabled: true,
      MetricName: metricName,
      SampledRequestsEnabled: true,
    });
    const waf = env.enableWaf
      ? yield* AWS.WAFv2.WebACL("CloudFrontWaf", {
          webAclName: `${prefix}-cloudfront-waf`,
          scope: "CLOUDFRONT",
          defaultAction: { Allow: {} },
          visibilityConfig: visibility(`${prefix}-WebACL`),
          rules: [
            {
              Name: "AWSManagedRulesCommonRuleSet",
              Priority: 1,
              Statement: {
                ManagedRuleGroupStatement: { VendorName: "AWS", Name: "AWSManagedRulesCommonRuleSet" },
              },
              OverrideAction: { None: {} },
              VisibilityConfig: visibility(`${prefix}-CommonRuleSetMetric`),
            },
            {
              Name: "AWSManagedRulesKnownBadInputsRuleSet",
              Priority: 2,
              Statement: {
                ManagedRuleGroupStatement: {
                  VendorName: "AWS",
                  Name: "AWSManagedRulesKnownBadInputsRuleSet",
                },
              },
              OverrideAction: { None: {} },
              VisibilityConfig: visibility(`${prefix}-BadInputsRuleSetMetric`),
            },
            {
              Name: "RateLimitRule",
              Priority: 3,
              Action: { Block: {} },
              Statement: { RateBasedStatement: { Limit: 2000, AggregateKeyType: "IP" } },
              VisibilityConfig: visibility(`${prefix}-RateLimitMetric`),
            },
            {
              // Countries under comprehensive US sanctions.
              Name: "GeoBlockRule",
              Priority: 4,
              Action: { Block: {} },
              Statement: { GeoMatchStatement: { CountryCodes: ["CU", "IR", "KP", "SY"] } },
              VisibilityConfig: visibility(`${prefix}-GeoBlockMetric`),
            },
          ],
          tags: tags("waf", "security", { Name: `${prefix}-cloudfront-waf` }),
        })
      : undefined;

    const site = yield* StaticSite("MarketingSite", {
      name: `${prefix}-marketing`,
      // Not "-marketing-site-": that name belongs to the dev preview bucket (marketing-preview).
      bucketName: `${prefix}-marketing-${account.accountId}`,
      comment: `Marketing site - ${domains.root} (${env.name})`,
      primaryDomain: domains.root,
      aliases: domains.marketingAliases,
      redirectHosts: domains.marketingRedirectHosts,
      certificateArn: validation.certificateArn,
      webAclArn: waf?.webAclArn,
      logBucketDomainName: Output.interpolate`${logs.bucketName}.s3.amazonaws.com`,
      logPrefix: "marketing/",
      apiOrigin: `https://${domains.api}`,
      extraConnectSrc: env.marketingCsp.connectSrc,
      extraFrameSrc: env.marketingCsp.frameSrc,
      extraScriptSrc: env.marketingCsp.scriptSrc,
      tags: tags("cloudfront", "marketing"),
    });

    // marketing-site.yml: sync the site bucket, invalidate and read the distribution.
    const webDeployRole = yield* AWS.IAM.Role("GithubWebDeployRole", {
      roleName: `${prefix}-github-web-deploy-role`,
      description: `GitHub Actions role that publishes the ${env.name} marketing site`,
      assumeRolePolicyDocument: githubTrustPolicy(account.accountId, subjects.webDeploy),
      maxSessionDuration: "1 hour",
      inlinePolicies: {
        "publish-marketing-site": {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "ListSiteBucket",
              Effect: "Allow",
              Action: ["s3:ListBucket", "s3:GetBucketLocation"],
              Resource: site.bucketArn,
            },
            {
              Sid: "WriteSiteObjects",
              Effect: "Allow",
              Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
              Resource: Output.interpolate`${site.bucketArn}/*`,
            },
            {
              Sid: "InvalidateAndReadDistribution",
              Effect: "Allow",
              Action: [
                "cloudfront:CreateInvalidation",
                "cloudfront:GetInvalidation",
                "cloudfront:GetDistribution",
              ],
              Resource: site.distributionArn,
            },
          ],
        },
      },
      tags: tags("iam", "security", { WorkflowType: "web-deploy" }),
    });

    return {
      // GitHub secrets (see .github/workflows/SECRETS.md): AWS_INFRASTRUCTURE_CI_ROLE_ARN and
      // AWS_INFRASTRUCTURE_PLAN_ROLE_ARN on <env>-infrastructure, AWS_WEB_DEPLOY_ROLE_ARN on
      // <env>-web.
      githubDeployRoleArn: deployRole.roleArn,
      githubPlanRoleArn: planRole.roleArn,
      githubWebDeployRoleArn: webDeployRole.roleArn,
      // MARKETING_S3_BUCKET and MARKETING_CLOUDFRONT_DISTRIBUTION_ID for <env>-web.
      marketingSiteBucket: site.bucketName,
      marketingSiteDistributionId: site.distributionId,
      // DNSimple: ALIAS/CNAME every alias to this name.
      marketingSiteDistributionDomain: site.distributionDomainName,
      marketingSiteUrl: `https://${domains.root}`,
      applicationUrls: {
        marketing: `https://${domains.root}`,
        dashboard: `https://${domains.dashboard}`,
        api: `https://${domains.api}`,
      },
    };
  }),
);
