// Per-account and per-environment settings. This file replaces the Terraform *.tfvars and
// *.backend.hcl files: every value here is committed to git, so never put a secret in it
// (secrets come from AWS Secrets Manager or the GitHub environment).
//
// Layout (ADR-0010): an AWS Organization with a dev account, which hosts the dev and staging
// environments, and a prod account. Each account has one account-layer stack (GitHub OIDC
// provider and network); each environment has one platform stack.

export const PROJECT = "pdf-accessibility";
export const GITHUB_REPO = "b00y0h/make-pdf-accessible";
export const ROOT_DOMAIN = "makepdfaccessible.com";
export const GITHUB_OIDC_URL = "https://token.actions.githubusercontent.com";

export type AccountName = "nonprod" | "prod";
export type EnvironmentName = "dev" | "staging" | "prod";

export interface AccountConfig {
  readonly name: AccountName;
  readonly accountId: string;
  readonly region: string;
  readonly costCenter: string;
  /** Use a different range per account so the VPCs can be peered later. */
  readonly vpcCidr: string;
  /** Availability zones for the platform subnets, in order (2 or 3). */
  readonly availabilityZones: readonly string[];
  /** 1 is cheapest (non-prod); one per AZ survives an AZ outage (prod). */
  readonly natGatewayCount: number;
  /**
   * AWS services reached through interface endpoints instead of the NAT gateway
   * (each costs about $7 a month per AZ).
   */
  readonly interfaceEndpoints: readonly string[];
}

export interface EnvironmentConfig {
  readonly name: EnvironmentName;
  readonly account: AccountName;
  readonly costCenter: string;
  readonly dataSensitivity: "internal" | "confidential";
  readonly enableWaf: boolean;
  readonly logRetentionDays: number;
  /** Extra CSP origins for the marketing site (analytics collector, CAPTCHA). */
  readonly marketingCsp: {
    readonly connectSrc: readonly string[];
    readonly frameSrc: readonly string[];
    readonly scriptSrc: readonly string[];
  };
}

export const ACCOUNTS: Record<AccountName, AccountConfig> = {
  // Dev account (pdf-accessibility-dev): dev and staging share this network. One NAT gateway
  // and no interface endpoints keep the fixed cost low.
  nonprod: {
    name: "nonprod",
    accountId: "403030570295",
    region: "us-east-1",
    costCenter: "CC-DEV-001",
    vpcCidr: "10.0.0.0/16",
    availabilityZones: ["us-east-1a", "us-east-1b"],
    natGatewayCount: 1,
    interfaceEndpoints: [],
  },
  // Prod account (pdf-accessibility-prod): a NAT gateway per AZ, and interface endpoints so
  // calls to AWS APIs stay inside the VPC.
  prod: {
    name: "prod",
    accountId: "774697187580",
    region: "us-east-1",
    costCenter: "CC-PRD-001",
    vpcCidr: "10.1.0.0/16",
    availabilityZones: ["us-east-1a", "us-east-1b"],
    natGatewayCount: 2,
    interfaceEndpoints: ["sts", "logs", "bedrock-runtime", "textract", "ecr.api", "ecr.dkr"],
  },
};

const noExtraCsp = { connectSrc: [], frameSrc: [], scriptSrc: [] } as const;

export const ENVIRONMENTS: Record<EnvironmentName, EnvironmentConfig> = {
  dev: {
    name: "dev",
    account: "nonprod",
    costCenter: "CC-DEV-001",
    dataSensitivity: "internal",
    enableWaf: false,
    logRetentionDays: 14,
    marketingCsp: noExtraCsp,
  },
  staging: {
    name: "staging",
    account: "nonprod",
    costCenter: "CC-STG-001",
    dataSensitivity: "confidential",
    enableWaf: true,
    logRetentionDays: 30,
    marketingCsp: noExtraCsp,
  },
  prod: {
    name: "prod",
    account: "prod",
    costCenter: "CC-PRD-001",
    dataSensitivity: "confidential",
    enableWaf: true,
    logRetentionDays: 90,
    marketingCsp: noExtraCsp,
  },
};

const isAccountName = (value: string): value is AccountName => value in ACCOUNTS;
const isEnvironmentName = (value: string): value is EnvironmentName => value in ENVIRONMENTS;

/** The account-layer stack's stage must name an account: `nonprod` or `prod`. */
export const accountFor = (stage: string): AccountConfig => {
  if (!isAccountName(stage)) {
    throw new Error(
      `Stage "${stage}" is not an account. The account stack deploys with --stage nonprod or --stage prod.`,
    );
  }
  return ACCOUNTS[stage];
};

/** Platform and preview stacks deploy once per environment: `dev`, `staging` or `prod`. */
export const environmentFor = (stage: string): EnvironmentConfig => {
  if (!isEnvironmentName(stage)) {
    throw new Error(
      `Stage "${stage}" is not an environment. Use --stage dev, --stage staging or --stage prod.`,
    );
  }
  return ENVIRONMENTS[stage];
};

export const accountOf = (env: EnvironmentConfig): AccountConfig => ACCOUNTS[env.account];

export const namePrefix = (env: EnvironmentConfig | AccountConfig): string =>
  `${PROJECT}-${env.name}`;

/**
 * Environment-aware host names (AWS deployment Spec 3). Production serves the root domain;
 * other environments use <env>.<root>, dashboard-<env>. and api-<env>. so each account can hold
 * its own CloudFront aliases (aliases are globally unique).
 */
export const domainsFor = (env: EnvironmentConfig) => {
  const isProduction = env.name === "prod";
  const root = isProduction ? ROOT_DOMAIN : `${env.name}.${ROOT_DOMAIN}`;
  const www = `www.${ROOT_DOMAIN}`;
  return {
    root,
    www,
    dashboard: isProduction ? `dashboard.${ROOT_DOMAIN}` : `dashboard-${env.name}.${ROOT_DOMAIN}`,
    api: isProduction ? `api.${ROOT_DOMAIN}` : `api-${env.name}.${ROOT_DOMAIN}`,
    marketingAliases: isProduction ? [root, www] : [root],
    marketingRedirectHosts: isProduction ? [www] : [],
  };
};
