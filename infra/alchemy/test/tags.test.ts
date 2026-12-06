import { describe, expect, it } from "vitest";
import { costTags, REQUIRED_TAG_KEYS } from "../src/tags.ts";

describe("cost-allocation tags", () => {
  it("always carries the keys the costs dashboard filters on", () => {
    const tags = costTags({ environment: "dev", costCenter: "CC-DEV-001", service: "s3", component: "storage" });
    for (const key of REQUIRED_TAG_KEYS) expect(tags[key]).toBeTruthy();
    expect(tags.managed_by).toBe("alchemy");
  });

  it("never uses '&', which IAM and S3 reject in tag values", () => {
    const tags = costTags({ environment: "prod", costCenter: "CC-PRD-001", service: "iam", component: "security" });
    for (const value of Object.values(tags)) expect(value).not.toContain("&");
  });
});
