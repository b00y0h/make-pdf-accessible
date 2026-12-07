import { describe, expect, it } from "vitest";
import { ENVIRONMENTS } from "../src/config.ts";
import {
  rolesAnywhereTrustPolicy,
  WORKLOADS,
  workloadCommonName,
  workloadPolicy,
} from "../src/platform/roles-anywhere.ts";

const actionsOf = (env: keyof typeof ENVIRONMENTS, workload: (typeof WORKLOADS)[number]) =>
  workloadPolicy(ENVIRONMENTS[env], workload).Statement.flatMap((s) => s.Action);

describe("IAM Roles Anywhere (ADR-0013)", () => {
  it("trusts only Roles Anywhere, our CA and the workload's own certificate", () => {
    const policy = rolesAnywhereTrustPolicy(ENVIRONMENTS.dev, "pipeline");
    const [statement] = policy.Statement;
    expect(statement?.Principal).toEqual({ Service: "rolesanywhere.amazonaws.com" });
    expect(statement?.Condition.StringEquals).toEqual({
      "aws:PrincipalTag/x509Issuer/CN": [
        "pdf-accessibility-nonprod roles-anywhere-ca",
        "pdf-accessibility-nonprod roles-anywhere-issuing-ca",
      ],
      "aws:PrincipalTag/x509Subject/CN": "pdf-accessibility-dev-pipeline",
    });
    expect(statement?.Condition.ArnLike["aws:SourceArn"]).toBe(
      "arn:aws:rolesanywhere:us-east-1:403030570295:trust-anchor/*",
    );
  });

  it("keeps dev and staging apart in the shared dev account", () => {
    expect(workloadCommonName(ENVIRONMENTS.dev, "api")).not.toBe(
      workloadCommonName(ENVIRONMENTS.staging, "api"),
    );
    const staging = JSON.stringify(workloadPolicy(ENVIRONMENTS.staging, "pipeline"));
    expect(staging).not.toContain("pdf-accessibility-dev-");
  });

  it("lets only the pipeline sign evidence, and only with the evidence key", () => {
    expect(actionsOf("dev", "pipeline")).toContain("kms:Sign");
    expect(actionsOf("dev", "api")).not.toContain("kms:Sign");
    expect(actionsOf("dev", "edge")).not.toContain("kms:Sign");
    const signing = workloadPolicy(ENVIRONMENTS.dev, "pipeline").Statement.find((s) =>
      s.Action.includes("kms:Sign"),
    );
    expect(signing?.Condition).toEqual({
      "ForAnyValue:StringEquals": {
        "kms:ResourceAliases": "alias/pdf-accessibility-dev-evidence-signing",
      },
    });
  });

  it("requires a tenant in the encryption context for every data key", () => {
    for (const workload of WORKLOADS) {
      const dataKeys = workloadPolicy(ENVIRONMENTS.prod, workload).Statement.find(
        (s) => s.Sid === "TenantDataKeys",
      );
      expect(dataKeys?.Condition?.Null).toEqual({ "kms:EncryptionContext:tenant_id": "false" });
    }
  });

  it("gives Bedrock to the pipeline only, and never a wildcard action", () => {
    expect(actionsOf("prod", "pipeline")).toContain("bedrock:InvokeModel");
    expect(actionsOf("prod", "api").some((a) => a.startsWith("bedrock:"))).toBe(false);
    expect(actionsOf("prod", "edge").some((a) => a.startsWith("bedrock:"))).toBe(false);
    for (const workload of WORKLOADS) {
      for (const action of actionsOf("prod", workload)) expect(action).not.toContain("*");
    }
  });

  it("never reaches the R2 side, the state tables or IAM", () => {
    for (const workload of WORKLOADS) {
      for (const action of actionsOf("dev", workload)) {
        expect(action).toMatch(/^(kms|s3|bedrock|ses):/);
      }
    }
  });
});
