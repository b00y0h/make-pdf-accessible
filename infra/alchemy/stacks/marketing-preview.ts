// Marketing site preview: the static site on its *.cloudfront.net address, plus a deploy role for
// .github/workflows/marketing-site.yml. It lets a non-production environment show the marketing
// site without the platform stack's custom domain, certificate, WAF and log bucket. Ported from
// infra/terraform/marketing-preview, which is live in the dev account: see infra/alchemy/README.md
// ("Adopting what Terraform created") before the first deploy.
//
//   pnpm alchemy deploy --config stacks/marketing-preview.ts --stage dev --profile pdf-dev
import * as AWS from "@alchemy.run/aws";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { accountOf, ENVIRONMENTS, environmentFor, namePrefix } from "../src/config.ts";
import { StaticSite } from "../src/constructs/static-site.ts";
import { githubSubjects, githubTrustPolicy } from "../src/github.ts";
import { assertAccount, cliStage, stackOptions } from "../src/runtime.ts";
import { costTags } from "../src/tags.ts";

const initial = accountOf(ENVIRONMENTS[cliStage() as keyof typeof ENVIRONMENTS] ?? ENVIRONMENTS.dev);

export default Alchemy.Stack(
  "MarketingPreview",
  stackOptions({
    // Shares the environment's state table with the platform stack; state is keyed by stack.
    stateName: cliStage() ?? "dev",
    accountId: initial.accountId,
    region: initial.region,
  }),
  Effect.gen(function* () {
    const env = environmentFor(yield* Stage);
    if (env.name === "prod") {
      return yield* Effect.die(
        new Error("Previews are for dev or staging. Production uses the platform stack."),
      );
    }
    const account = accountOf(env);
    yield* assertAccount(account.accountId);
    const prefix = namePrefix(env);
    const tags = costTags(
      {
        environment: env.name,
        costCenter: env.costCenter,
        service: "cloudfront",
        component: "marketing",
        dataSensitivity: "public",
      },
      { Project: "pdf-accessibility" },
    );

    const site = yield* StaticSite("MarketingSite", {
      name: `${prefix}-marketing-preview`,
      bucketName: `${prefix}-marketing-site-${account.accountId}`,
      // The workflow's fallback discovery matches distributions whose comment starts with
      // "Marketing site".
      comment: `Marketing site - preview (${env.name})`,
      tags,
    });

    // Only what marketing-site.yml's publish step does: sync one bucket, invalidate and read one
    // distribution. The role trusts exactly the <env>-web GitHub environment the job runs in.
    const deployRole = yield* AWS.IAM.Role("WebDeployRole", {
      roleName: `${prefix}-marketing-preview-deploy`,
      description: `GitHub Actions deploy role for the ${env.name} marketing site preview`,
      assumeRolePolicyDocument: githubTrustPolicy(account.accountId, [
        githubSubjects().environment(`${env.name}-web`),
      ]),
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
      tags,
    });

    return {
      // MARKETING_S3_BUCKET, MARKETING_CLOUDFRONT_DISTRIBUTION_ID and AWS_WEB_DEPLOY_ROLE_ARN for
      // the <env>-web GitHub environment.
      marketingSiteBucket: site.bucketName,
      marketingSiteDistributionId: site.distributionId,
      githubWebDeployRoleArn: deployRole.roleArn,
      marketingSiteUrl: Output.interpolate`https://${site.distributionDomainName}`,
    };
  }),
);
