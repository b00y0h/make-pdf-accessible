import { describe, expect, it } from "vitest";
import { contentSecurityPolicy } from "../src/constructs/security-headers.ts";

describe("content security policy", () => {
  it("allows the API origin for fetch and forms and nothing else by default", () => {
    const csp = contentSecurityPolicy({ apiOrigin: "https://api.makepdfaccessible.com" });
    expect(csp).toContain("connect-src 'self' https://api.makepdfaccessible.com");
    expect(csp).toContain("form-action 'self' https://api.makepdfaccessible.com");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("adds extra origins where asked", () => {
    const csp = contentSecurityPolicy({ extraFrameSrc: ["https://captcha.example"] });
    expect(csp).toContain("frame-src https://captcha.example");
  });
});
