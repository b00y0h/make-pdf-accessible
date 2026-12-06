// GitHub Actions OIDC trust. The provider exists once per account (account stack); roles in the
// platform and preview stacks trust it by ARN, which is fixed by the account id and the URL.
import { GITHUB_OIDC_URL, GITHUB_REPO } from "./config.ts";

const OIDC_HOST = new URL(GITHUB_OIDC_URL).host;

export const githubOidcProviderArn = (accountId: string) =>
  `arn:aws:iam::${accountId}:oidc-provider/${OIDC_HOST}`;

/**
 * The subject (sub claim) GitHub presents depends on the job. A job that declares a GitHub
 * environment presents environment:<name> instead of its branch, so a role used by such a job
 * trusts that environment, and who may deploy (reviewers, branches) is set on the environment.
 */
export const githubSubjects = (repo: string = GITHUB_REPO) => ({
  main: `repo:${repo}:ref:refs/heads/main`,
  develop: `repo:${repo}:ref:refs/heads/develop`,
  pullRequest: `repo:${repo}:pull_request`,
  tags: `repo:${repo}:ref:refs/tags/*`,
  environment: (name: string) => `repo:${repo}:environment:${name}`,
});

/** A trust policy that lets GitHub Actions jobs with one of `subjects` assume the role. */
export const githubTrustPolicy = (accountId: string, subjects: readonly string[]) => {
  if (subjects.length === 0) throw new Error("A GitHub role must trust at least one subject.");
  return {
    Version: "2012-10-17" as const,
    Statement: [
      {
        Effect: "Allow" as const,
        Principal: { Federated: githubOidcProviderArn(accountId) },
        Action: ["sts:AssumeRoleWithWebIdentity"],
        Condition: {
          StringEquals: { [`${OIDC_HOST}:aud`]: "sts.amazonaws.com" },
          // One StringLike list per role, so a role trusts every listed subject.
          StringLike: { [`${OIDC_HOST}:sub`]: [...subjects] },
        },
      },
    ],
  };
};

/**
 * Which GitHub jobs may assume each role. develop and pull requests reach dev only; staging
 * (which shares the dev account) and prod accept only their own GitHub environments and main.
 */
export const roleSubjects = (environment: string) => {
  const s = githubSubjects();
  const isDev = environment === "dev";
  return {
    // infra-ci.yml deploy job and rollback.yml run in <env>-infrastructure, whose protection
    // rules (reviewers, branches) decide who may deploy.
    deploy: [s.environment(`${environment}-infrastructure`)],
    // infra-ci.yml plans by hand in <env>-infrastructure (where its secret lives). main, and in
    // dev also develop and pull requests, may plan too, for a plan against the real account.
    plan: [
      s.environment(`${environment}-infrastructure`),
      ...(isDev ? [s.main, s.develop, s.pullRequest] : [s.main]),
    ],
    // marketing-site.yml publishes only in <env>-web.
    webDeploy: [s.environment(`${environment}-web`)],
  };
};

