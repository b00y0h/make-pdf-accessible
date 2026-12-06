import { describe, expect, it } from "vitest";
import {
  ACCOUNTS,
  accountFor,
  accountOf,
  domainsFor,
  ENVIRONMENTS,
  environmentFor,
} from "../src/config.ts";
import { subnetCidrs } from "../src/network.ts";

describe("accounts and environments (ADR-0010)", () => {
  it("puts dev and staging in the dev account and prod in the prod account", () => {
    expect(accountOf(ENVIRONMENTS.dev).accountId).toBe("403030570295");
    expect(accountOf(ENVIRONMENTS.staging).accountId).toBe("403030570295");
    expect(accountOf(ENVIRONMENTS.prod).accountId).toBe("774697187580");
  });

  it("rejects stages that are not an account or environment", () => {
    expect(() => accountFor("dev")).toThrow(/not an account/);
    expect(() => environmentFor("qa")).toThrow(/not an environment/);
    expect(accountFor("prod")).toBe(ACCOUNTS.prod);
  });

  it("keeps the NAT count between 1 and the number of AZs", () => {
    for (const account of Object.values(ACCOUNTS)) {
      expect(account.natGatewayCount).toBeGreaterThanOrEqual(1);
      expect(account.natGatewayCount).toBeLessThanOrEqual(account.availabilityZones.length);
      expect(account.availabilityZones.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("gives the accounts non-overlapping VPC ranges so they can be peered", () => {
    expect(ACCOUNTS.nonprod.vpcCidr).not.toBe(ACCOUNTS.prod.vpcCidr);
  });
});

describe("subnet layout", () => {
  it("uses /20 private and /24 public subnets like the Terraform account layer", () => {
    expect(subnetCidrs("10.0.0.0/16", 2)).toEqual({
      private: ["10.0.0.0/20", "10.0.16.0/20"],
      public: ["10.0.240.0/24", "10.0.241.0/24"],
    });
    expect(subnetCidrs("10.1.0.0/16", 3).private[2]).toBe("10.1.32.0/20");
  });

  it("refuses a VPC that is not a /16", () => {
    expect(() => subnetCidrs("10.0.0.0/20", 2)).toThrow(/\/16/);
  });
});

describe("domains (AWS deployment Spec 3)", () => {
  it("serves the root and www in prod, with www redirecting", () => {
    const prod = domainsFor(ENVIRONMENTS.prod);
    expect(prod.marketingAliases).toEqual(["makepdfaccessible.com", "www.makepdfaccessible.com"]);
    expect(prod.marketingRedirectHosts).toEqual(["www.makepdfaccessible.com"]);
    expect(prod.api).toBe("api.makepdfaccessible.com");
  });

  it("prefixes every other environment so aliases never collide", () => {
    const dev = domainsFor(ENVIRONMENTS.dev);
    expect(dev.marketingAliases).toEqual(["dev.makepdfaccessible.com"]);
    expect(dev.marketingRedirectHosts).toEqual([]);
    expect(dev.dashboard).toBe("dashboard-dev.makepdfaccessible.com");
    expect(domainsFor(ENVIRONMENTS.staging).api).toBe("api-staging.makepdfaccessible.com");
  });
});
