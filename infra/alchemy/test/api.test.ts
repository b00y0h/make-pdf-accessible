import { describe, expect, it } from "vitest";
import {
  apiOrigin,
  ENVIRONMENTS,
  marketingOrigins,
  publicBucketName,
  publicUploadOrigin,
} from "../src/config.ts";
import { apiDomain, publicBucketCors, publicBucketLifecycle } from "../src/platform/api.ts";

describe("API origins", () => {
  it("serves prod on its custom domain and nonprod on workers.dev", () => {
    expect(apiOrigin(ENVIRONMENTS.prod)).toBe("https://api.makepdfaccessible.com");
    expect(apiOrigin(ENVIRONMENTS.dev)).toBe(
      "https://pdf-accessibility-dev-api.pdf-accessible-nonprod.workers.dev",
    );
    expect(apiDomain(ENVIRONMENTS.prod)).toEqual({
      name: "api.makepdfaccessible.com",
      zoneName: "makepdfaccessible.com",
    });
    expect(apiDomain(ENVIRONMENTS.dev)).toBeUndefined();
  });

  it("lets only the environment's marketing site call the public routes", () => {
    expect(marketingOrigins(ENVIRONMENTS.prod)).toEqual([
      "https://makepdfaccessible.com",
      "https://www.makepdfaccessible.com",
    ]);
    expect(marketingOrigins(ENVIRONMENTS.dev)).toEqual([
      "https://pdf-accessibility-dev-marketing.pdf-accessible-nonprod.workers.dev",
    ]);
  });
});

describe("public bucket", () => {
  it("is named per environment and uploaded to on its virtual-hosted R2 endpoint", () => {
    expect(publicBucketName(ENVIRONMENTS.staging)).toBe("pdf-accessibility-staging-public");
    expect(publicUploadOrigin(ENVIRONMENTS.prod)).toBe(
      "https://pdf-accessibility-prod-public.d752af9db393a2e9fac43f60af3edcf8.r2.cloudflarestorage.com",
    );
  });

  it("deletes check uploads after a day and keeps intake records", () => {
    const deletes = publicBucketLifecycle.filter((rule) => rule.deleteObjectsTransition);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.prefix).toBe("checks/");
    expect(deletes[0]?.deleteObjectsTransition?.condition).toEqual({ type: "Age", maxAge: 86400 });
  });

  it("accepts presigned PUTs from the marketing origins only", () => {
    const [rule] = publicBucketCors(ENVIRONMENTS.prod);
    expect(rule?.allowedMethods).toEqual(["PUT"]);
    expect(rule?.allowedOrigins).toEqual(marketingOrigins(ENVIRONMENTS.prod));
  });
});
