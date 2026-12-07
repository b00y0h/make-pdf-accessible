// Account layer: resources that exist once per AWS account and are shared by every environment
// the account hosts. The dev account hosts dev and staging; the prod account hosts prod
// (ADR-0010).
//
//   - the GitHub Actions OIDC identity provider (IAM allows one per URL per account)
//   - the IAM Roles Anywhere trust anchor: our offline CA's certificate, which Cloudflare
//     workloads' certificates chain to (ADR-0013)
//
// There is no VPC, subnet, NAT gateway or endpoint: nothing in the platform runs in a VPC
// (ADR-0013), so the account layer has no hourly cost.
//
//   pnpm alchemy deploy --config stacks/account.ts --stage nonprod --profile pdf-dev
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as AWS from "@alchemy.run/aws";
import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import {
  accountFor,
  ACCOUNTS,
  GITHUB_OIDC_URL,
  PROJECT,
  rolesAnywhereCaFile,
  rolesAnywhereIssuingCaFile,
} from "../src/config.ts";
import { assertAccount, cliStage, stackOptions } from "../src/runtime.ts";
import { costTags } from "../src/tags.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The stage names the account. An unknown stage falls back to nonprod here and then fails in
// the program with a clear message.
const initial = ACCOUNTS[cliStage() as keyof typeof ACCOUNTS] ?? ACCOUNTS.nonprod;

export default Alchemy.Stack(
  "Account",
  stackOptions({ stateName: "account", accountId: initial.accountId, region: initial.region }),
  Effect.gen(function* () {
    const account = accountFor(yield* Stage);
    yield* assertAccount(account.accountId);

    const prefix = `${PROJECT}-${account.name}`;
    const tags = (extra: Record<string, string> = {}) =>
      costTags(
        {
          environment: account.name,
          costCenter: account.costCenter,
          service: "account",
          component: "platform",
        },
        extra,
      );

    // GitHub Actions OIDC provider. Protected: every deploy role in the account trusts it.
    const github = yield* AWS.IAM.OpenIDConnectProvider("GithubOidc", {
      url: GITHUB_OIDC_URL,
      clientIDList: ["sts.amazonaws.com"],
      thumbprintList: [
        "6938fd4d98bab03faadb97b34396831e3780aea1",
        "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
      ],
      tags: tags({ Name: `${prefix}-github-oidc-provider` }),
    }).pipe(Alchemy.RemovalPolicy.protect());

    // Roles Anywhere trust anchor. Skipped until the CA exists: create it (README, "IAM Roles
    // Anywhere CA") and commit its certificate as certs/roles-anywhere-ca-<account>.pem.
    const caFile = rolesAnywhereCaFile(account, ROOT);
    const trustAnchor = existsSync(caFile)
      ? yield* AWS.RolesAnywhere.TrustAnchor("RolesAnywhereTrustAnchor", {
          trustAnchorName: `${prefix}-roles-anywhere`,
          certificateBundle: readFileSync(caFile, "utf8"),
          enabled: true,
          // Warn 30 days before the CA certificate expires.
          notificationSettings: [
            { event: "CA_CERTIFICATE_EXPIRY", enabled: true, threshold: "30 days", channel: "ALL" },
          ],
          tags: tags({ Name: `${prefix}-roles-anywhere` }),
        }).pipe(Alchemy.RemovalPolicy.protect())
      : yield* Effect.as(
          Effect.logWarning(
            `No Roles Anywhere CA certificate at ${caFile}; the trust anchor is skipped until it exists.`,
          ),
          undefined,
        );

    // The issuing CA's trust anchor: the renewal workflow's CA (README, "Automatic renewal").
    const issuingFile = rolesAnywhereIssuingCaFile(account, ROOT);
    const issuingTrustAnchor = existsSync(issuingFile)
      ? yield* AWS.RolesAnywhere.TrustAnchor("RolesAnywhereIssuingTrustAnchor", {
          trustAnchorName: `${prefix}-roles-anywhere-issuing`,
          certificateBundle: readFileSync(issuingFile, "utf8"),
          enabled: true,
          notificationSettings: [
            { event: "CA_CERTIFICATE_EXPIRY", enabled: true, threshold: "45 days", channel: "ALL" },
          ],
          tags: tags({ Name: `${prefix}-roles-anywhere-issuing` }),
        }).pipe(Alchemy.RemovalPolicy.protect())
      : undefined;

    return {
      githubOidcProviderArn: github.openIDConnectProviderArn,
      rolesAnywhereTrustAnchorArn: trustAnchor?.trustAnchorArn,
      // Workloads use this one: the renewal workflow issues their certificates.
      rolesAnywhereIssuingTrustAnchorArn: issuingTrustAnchor?.trustAnchorArn,
    };
  }),
);
