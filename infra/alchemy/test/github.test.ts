import { describe, expect, it } from "vitest";
import { githubOidcProviderArn, githubTrustPolicy, roleSubjects } from "../src/github.ts";

describe("GitHub OIDC trust", () => {
  it("derives the provider ARN from the account", () => {
    expect(githubOidcProviderArn("403030570295")).toBe(
      "arn:aws:iam::403030570295:oidc-provider/token.actions.githubusercontent.com",
    );
  });

  it("lists every subject in one StringLike condition", () => {
    const policy = githubTrustPolicy("403030570295", ["a", "b"]);
    const condition = policy.Statement[0]!.Condition;
    expect(condition.StringEquals).toEqual({
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    });
    expect(condition.StringLike).toEqual({ "token.actions.githubusercontent.com:sub": ["a", "b"] });
  });

  it("refuses a role that trusts nobody", () => {
    expect(() => githubTrustPolicy("403030570295", [])).toThrow();
  });

  it("lets pull requests and develop reach dev roles only", () => {
    const pr = "repo:b00y0h/make-pdf-accessible:pull_request";
    const develop = "repo:b00y0h/make-pdf-accessible:ref:refs/heads/develop";
    expect(roleSubjects("dev").plan).toContain(pr);
    expect(roleSubjects("dev").plan).toContain(develop);
    for (const env of ["staging", "prod"]) {
      const all = Object.values(roleSubjects(env)).flat();
      expect(all).not.toContain(pr);
      expect(all).not.toContain(develop);
    }
  });

  it("deploys only from the environment's protected GitHub environments", () => {
    expect(roleSubjects("prod").deploy).toEqual([
      "repo:b00y0h/make-pdf-accessible:environment:prod-infrastructure",
    ]);
    expect(roleSubjects("prod").plan).toEqual([
      "repo:b00y0h/make-pdf-accessible:environment:prod-infrastructure",
      "repo:b00y0h/make-pdf-accessible:ref:refs/heads/main",
    ]);
    expect(roleSubjects("staging").webDeploy).toEqual([
      "repo:b00y0h/make-pdf-accessible:environment:staging-web",
    ]);
  });
});
