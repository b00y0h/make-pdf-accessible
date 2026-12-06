import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy } from "../src/constructs/static-site.ts";
import { viewerRequestCode } from "../src/constructs/viewer-request.ts";

type Request = { uri: string; headers: Record<string, { value: string }>; querystring: Record<string, unknown> };

const handlerFor = (primaryDomain: string, redirectHosts: string[]) => {
  const context: { handler?: (event: { request: Request }) => any } = {};
  runInNewContext(`${viewerRequestCode({ primaryDomain, redirectHosts })}\nthis.handler = handler;`, context);
  return (uri: string, host: string, querystring: Record<string, unknown> = {}) =>
    context.handler!({ request: { uri, headers: { host: { value: host } }, querystring } });
};

describe("viewer-request function", () => {
  const prod = handlerFor("makepdfaccessible.com", ["www.makepdfaccessible.com"]);

  it("redirects www to the canonical host, keeping path and query", () => {
    const response = prod("/pricing/", "www.makepdfaccessible.com", { plan: { value: "team" } });
    expect(response.statusCode).toBe(301);
    expect(response.headers.location.value).toBe("https://makepdfaccessible.com/pricing/?plan=team");
  });

  it("rewrites directory requests to the exported index object", () => {
    expect(prod("/pricing/", "makepdfaccessible.com").uri).toBe("/pricing/index.html");
    expect(prod("/", "makepdfaccessible.com").uri).toBe("/index.html");
  });

  it("redirects extensionless paths to the trailing-slash form", () => {
    expect(prod("/pricing", "makepdfaccessible.com").headers.location.value).toBe(
      "https://makepdfaccessible.com/pricing/",
    );
  });

  it("passes files through", () => {
    expect(prod("/_next/static/app.js", "makepdfaccessible.com").uri).toBe("/_next/static/app.js");
  });

  it("redirects on the request's own host when the site has no custom domain", () => {
    const preview = handlerFor("", []);
    expect(preview("/check", "d123.cloudfront.net").headers.location.value).toBe(
      "https://d123.cloudfront.net/check/",
    );
  });
});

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
