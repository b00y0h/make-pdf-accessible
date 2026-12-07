// Per-account and per-environment settings. This file replaces the Terraform *.tfvars and
// *.backend.hcl files: every value here is committed to git, so never put a secret in it
// (secrets come from AWS Secrets Manager or the GitHub environment).
//
// Layout (ADR-0010, ADR-0013): an AWS Organization with a dev account, which hosts the dev and
// staging environments, and a prod account, each paired with a Cloudflare account (`nonprod`,
// `prod`). Each AWS account has one account-layer stack (GitHub OIDC provider and the IAM Roles
// Anywhere trust anchor); each environment has one platform stack and one marketing stack.

export const PROJECT = 'pdf-accessibility';
export const GITHUB_REPO = 'b00y0h/make-pdf-accessible';
export const ROOT_DOMAIN = 'makepdfaccessible.com';
export const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';

export type AccountName = 'nonprod' | 'prod';
export type EnvironmentName = 'dev' | 'staging' | 'prod';

export interface AccountConfig {
  readonly name: AccountName;
  readonly accountId: string;
  readonly region: string;
  readonly costCenter: string;
  /**
   * The Cloudflare account paired with this AWS account (ADR-0013): `nonprod` holds dev and
   * staging, `prod` holds prod. The id is not a secret; record it here once the account exists so
   * every stack refuses credentials for another Cloudflare account. Until then it is undefined
   * and the check is skipped.
   */
  readonly cloudflare: {
    readonly accountName: string;
    readonly accountId: string | undefined;
    /**
     * The account's workers.dev subdomain (`<worker>.<subdomain>.workers.dev`), where Workers
     * without a custom domain serve. Only nonprod uses it: prod Workers have custom domains.
     */
    readonly workersDevSubdomain?: string;
  };
  /** The Neon project that holds this account's databases (ADR-0006, Enterprise Spec 1). */
  readonly neonProject: string;
}

export type Tier = 'free' | 'starter' | 'team' | 'campus' | 'system';

/** A Cloudflare Container class: one per heavy or Python step (ADR-0013). */
export interface ContainerSizing {
  /** Cloudflare instance type: lite, basic, standard-1 to standard-4. */
  readonly instanceType:
    | 'lite'
    | 'basic'
    | 'standard-1'
    | 'standard-2'
    | 'standard-3'
    | 'standard-4';
  readonly maxInstances: number;
}

export type ContainerName =
  | 'api'
  | 'engine-pdfix'
  | 'validator-verapdf'
  | 'validator-html'
  | 'ocr'
  | 'pipeline'
  | 'crawler';

export interface EnvironmentConfig {
  readonly name: EnvironmentName;
  readonly account: AccountName;
  readonly costCenter: string;
  readonly dataSensitivity: 'internal' | 'confidential';
  /** Extra CSP origins for the marketing site (analytics collector, CAPTCHA). */
  readonly marketingCsp: {
    readonly connectSrc: readonly string[];
    readonly frameSrc: readonly string[];
    readonly scriptSrc: readonly string[];
  };
  /**
   * Default page steps in flight per job, by tenant tier, until `plan_limits.page_concurrency`
   * exists (Pipeline specs, ADR-0002). Free jobs run small documents only.
   */
  readonly pageConcurrencyByTier: Readonly<Record<Tier, number>>;
  /** Instance size and ceiling for each Container class. */
  readonly containers: Readonly<Record<ContainerName, ContainerSizing>>;
  /**
   * Object Lock mode of the evidence bucket (ADR-0004): COMPLIANCE in prod, where nobody can
   * delete or shorten a pack before it expires; GOVERNANCE in dev and staging, so test packs can
   * be removed by a principal holding s3:BypassGovernanceRetention.
   */
  readonly evidenceObjectLockMode: 'GOVERNANCE' | 'COMPLIANCE';
  /**
   * Default evidence retention in days (ADR-0004: 3 years). The evidence step also sets each
   * object's retain-until date from the tenant's retention, which can extend but never shorten it.
   */
  readonly evidenceRetentionDays: number;
  /**
   * Email alerts for accepted marketing leads and site report requests (stacks/api.ts). `from`
   * must be on a domain onboarded to Cloudflare Email Sending in this environment's Cloudflare
   * account, so only prod has them: the nonprod account has no domain. Unset turns alerts off.
   */
  readonly leadAlerts?: {
    readonly from: string;
    readonly to: readonly string[];
  };
}

export const ACCOUNTS: Record<AccountName, AccountConfig> = {
  // Dev account (pdf-accessibility-dev): dev and staging.
  nonprod: {
    name: 'nonprod',
    accountId: '403030570295',
    region: 'us-east-1',
    costCenter: 'CC-DEV-001',
    cloudflare: {
      accountName: 'nonprod',
      accountId: '8bdf17844823b3a670768deba26d5021',
      workersDevSubdomain: 'pdf-accessible-nonprod',
    },
    neonProject: 'pdf-accessibility-nonprod',
  },
  // Prod account (pdf-accessibility-prod).
  prod: {
    name: 'prod',
    accountId: '774697187580',
    region: 'us-east-1',
    costCenter: 'CC-PRD-001',
    cloudflare: {
      accountName: 'prod',
      accountId: 'd752af9db393a2e9fac43f60af3edcf8',
    },
    neonProject: 'pdf-accessibility-prod',
  },
};

const noExtraCsp = { connectSrc: [], frameSrc: [], scriptSrc: [] } as const;

// The defaults the remediation PRD gives (50 Team, 200 Campus, 500 System); Starter sits
// between Free and Team.
const pageConcurrency = {
  free: 10,
  starter: 20,
  team: 50,
  campus: 200,
  system: 500,
} as const;

/** ADR-0004: evidence is kept 3 years by default. */
export const DEFAULT_EVIDENCE_RETENTION_DAYS = 1095;

// Small ceilings outside prod keep a runaway test from costing money. The engine and validators
// need the most memory (PDFix and veraPDF on large documents); the API stays small.
const containersFor = (
  scale: number
): Record<ContainerName, ContainerSizing> => ({
  api: { instanceType: 'basic', maxInstances: 2 * scale },
  'engine-pdfix': { instanceType: 'standard-2', maxInstances: 10 * scale },
  'validator-verapdf': { instanceType: 'standard-2', maxInstances: 5 * scale },
  'validator-html': { instanceType: 'basic', maxInstances: 5 * scale },
  ocr: { instanceType: 'standard-1', maxInstances: 10 * scale },
  pipeline: { instanceType: 'standard-1', maxInstances: 10 * scale },
  // Network-bound: one batch of a crawl per request (services/crawler).
  crawler: { instanceType: 'basic', maxInstances: 2 * scale },
});

export const ENVIRONMENTS: Record<EnvironmentName, EnvironmentConfig> = {
  dev: {
    name: 'dev',
    account: 'nonprod',
    costCenter: 'CC-DEV-001',
    dataSensitivity: 'internal',
    marketingCsp: noExtraCsp,
    pageConcurrencyByTier: pageConcurrency,
    containers: containersFor(1),
    evidenceObjectLockMode: 'GOVERNANCE',
    evidenceRetentionDays: DEFAULT_EVIDENCE_RETENTION_DAYS,
  },
  staging: {
    name: 'staging',
    account: 'nonprod',
    costCenter: 'CC-STG-001',
    dataSensitivity: 'confidential',
    marketingCsp: noExtraCsp,
    pageConcurrencyByTier: pageConcurrency,
    containers: containersFor(1),
    evidenceObjectLockMode: 'GOVERNANCE',
    evidenceRetentionDays: DEFAULT_EVIDENCE_RETENTION_DAYS,
  },
  prod: {
    name: 'prod',
    account: 'prod',
    costCenter: 'CC-PRD-001',
    dataSensitivity: 'confidential',
    marketingCsp: noExtraCsp,
    pageConcurrencyByTier: pageConcurrency,
    containers: containersFor(10),
    evidenceObjectLockMode: 'COMPLIANCE',
    evidenceRetentionDays: DEFAULT_EVIDENCE_RETENTION_DAYS,
    // Sent from the Email Sending subdomain to the team inbox (Email Routing forwards hello@).
    leadAlerts: {
      from: 'leads@mail.makepdfaccessible.com',
      to: ['hello@makepdfaccessible.com'],
    },
  },
};

const isAccountName = (value: string): value is AccountName =>
  value in ACCOUNTS;
const isEnvironmentName = (value: string): value is EnvironmentName =>
  value in ENVIRONMENTS;

/** The account-layer stack's stage must name an account: `nonprod` or `prod`. */
export const accountFor = (stage: string): AccountConfig => {
  if (!isAccountName(stage)) {
    throw new Error(
      `Stage "${stage}" is not an account. The account stack deploys with --stage nonprod or --stage prod.`
    );
  }
  return ACCOUNTS[stage];
};

/** Platform and preview stacks deploy once per environment: `dev`, `staging` or `prod`. */
export const environmentFor = (stage: string): EnvironmentConfig => {
  if (!isEnvironmentName(stage)) {
    throw new Error(
      `Stage "${stage}" is not an environment. Use --stage dev, --stage staging or --stage prod.`
    );
  }
  return ENVIRONMENTS[stage];
};

export const accountOf = (env: EnvironmentConfig): AccountConfig =>
  ACCOUNTS[env.account];

export const namePrefix = (env: EnvironmentConfig | AccountConfig): string =>
  `${PROJECT}-${env.name}`;

/**
 * Environment-aware host names (Deployment Spec 3). Production serves the root domain; other
 * environments use <env>.<root>, dashboard-<env>. and api-<env>. All are names in the one
 * makepdfaccessible.com zone.
 */
export const domainsFor = (env: EnvironmentConfig) => {
  const isProduction = env.name === 'prod';
  const root = isProduction ? ROOT_DOMAIN : `${env.name}.${ROOT_DOMAIN}`;
  const www = `www.${ROOT_DOMAIN}`;
  return {
    root,
    www,
    dashboard: isProduction
      ? `dashboard.${ROOT_DOMAIN}`
      : `dashboard-${env.name}.${ROOT_DOMAIN}`,
    api: isProduction ? `api.${ROOT_DOMAIN}` : `api-${env.name}.${ROOT_DOMAIN}`,
    marketingAliases: isProduction ? [root, www] : [root],
    marketingRedirectHosts: isProduction ? [www] : [],
  };
};

/** The workers.dev origin of one of an environment's Workers (nonprod only). */
const workersDevOrigin = (env: EnvironmentConfig, worker: string) => {
  const subdomain = accountOf(env).cloudflare.workersDevSubdomain;
  if (!subdomain) {
    throw new Error(
      `The ${env.account} Cloudflare account has no workersDevSubdomain in config.ts.`
    );
  }
  return `https://${namePrefix(env)}-${worker}.${subdomain}.workers.dev`;
};

/**
 * Where browsers reach an environment's API (the edge Worker, stacks/api.ts). Prod has its custom
 * domain. Dev and staging serve on workers.dev: their Workers are in the nonprod Cloudflare
 * account, which cannot use the makepdfaccessible.com zone (it is in the prod account).
 */
export const apiOrigin = (env: EnvironmentConfig) =>
  env.account === 'prod'
    ? `https://${domainsFor(env).api}`
    : workersDevOrigin(env, 'api');

/** The marketing site's origins, which may call the API's public routes (CORS). */
export const marketingOrigins = (env: EnvironmentConfig): string[] =>
  env.account === 'prod'
    ? domainsFor(env).marketingAliases.map((host) => `https://${host}`)
    : [workersDevOrigin(env, 'marketing')];

/**
 * The public R2 bucket (stacks/api.ts): free PDF check uploads under `checks/`, deleted after a
 * day, and the marketing forms' requests under `intake/`, kept until a CRM takes them over.
 */
export const publicBucketName = (env: EnvironmentConfig) =>
  `${namePrefix(env)}-public`;

/**
 * The host browsers upload free PDF checks to: the bucket's virtual-hosted S3 endpoint, which the
 * API presigns (services/api/app/services/pdf_check.py). The marketing CSP must allow it.
 */
export const publicUploadOrigin = (env: EnvironmentConfig) => {
  const accountId = accountOf(env).cloudflare.accountId;
  if (!accountId)
    throw new Error(
      `The ${env.account} Cloudflare account id is not in config.ts.`
    );
  return `https://${publicBucketName(env)}.${accountId}.r2.cloudflarestorage.com`;
};

/**
 * Names of the AWS slice's resources for one environment (ADR-0013). The specs that need them
 * create the keys and buckets (Enterprise Spec 1, Pipeline Specs 3 to 5); the Roles Anywhere
 * roles are scoped to these names now, so a workload can never reach another environment's.
 */
export const awsSliceNames = (env: EnvironmentConfig) => {
  const prefix = namePrefix(env);
  const account = accountOf(env);
  return {
    /** Object Lock evidence bucket (compliance mode in prod, governance elsewhere). */
    evidenceBucket: `${prefix}-evidence-${account.accountId}`,
    /** Object Lock bucket for the monthly audit exports (Enterprise Spec 4). */
    auditExportBucket: `${prefix}-audit-exports-${account.accountId}`,
    /** Asymmetric key that signs evidence packs. */
    evidenceSigningKeyAlias: `alias/${prefix}-evidence-signing` as const,
    /** Prefix of the tier keys (`-team`, `-campus`) and System tenants' keys (`-tenant-<id>`). */
    dataKeyAliasPrefix: `alias/${prefix}-data-`,
    /** SES sending identity. */
    sesIdentity: ROOT_DOMAIN,
  };
};

/** R2 bucket names for one environment (ADR-0013). Lowercase, at most 63 characters. */
export const r2BucketNames = (env: EnvironmentConfig) => {
  const prefix = namePrefix(env);
  return {
    incoming: `${prefix}-incoming`,
    originals: `${prefix}-originals`,
    artifacts: `${prefix}-artifacts`,
    pages: `${prefix}-pages`,
  } as const;
};

/**
 * The IAM Roles Anywhere CA for an AWS account (ADR-0013): an offline key pair whose certificate
 * is the account's trust anchor. Workload roles trust only certificates whose issuer CN is this.
 */
export const rolesAnywhereCaCommonName = (account: AccountConfig) =>
  `${PROJECT}-${account.name} roles-anywhere-ca`;

/**
 * Where the CA certificate (public, PEM) is committed: certs/roles-anywhere-ca-<account>.pem.
 * MPA_ROLES_ANYWHERE_CA_DIR points elsewhere (offline plans use a throwaway certificate).
 */
export const rolesAnywhereCaFile = (account: AccountConfig, root: string) =>
  `${process.env.MPA_ROLES_ANYWHERE_CA_DIR || `${root}/certs`}/roles-anywhere-ca-${account.name}.pem`;

/**
 * The account's issuing CA: a second, short-lived CA whose key lives in GitHub secrets so the
 * roles-anywhere-renew workflow can reissue workload certificates unattended. It is its own
 * trust anchor; the offline CA stays the break-glass way to issue by hand.
 */
export const rolesAnywhereIssuingCaCommonName = (account: AccountConfig) =>
  `${PROJECT}-${account.name} roles-anywhere-issuing-ca`;

/** certs/roles-anywhere-issuing-ca-<account>.pem, next to the offline CA's certificate. */
export const rolesAnywhereIssuingCaFile = (
  account: AccountConfig,
  root: string
) =>
  `${process.env.MPA_ROLES_ANYWHERE_CA_DIR || `${root}/certs`}/roles-anywhere-issuing-ca-${account.name}.pem`;

/** Neon region for every project: AWS us-east-1, next to the AWS slice (ADR-0013). */
export const NEON_REGION = 'aws-us-east-1';

/**
 * Where an environment's database lives (Enterprise Spec 1): its Neon project and branch.
 * Hyperdrive and migrations use the branch's direct endpoint; Containers use its pooled one.
 */
export const databaseFor = (env: EnvironmentConfig) => ({
  provider: 'neon' as const,
  project: accountOf(env).neonProject,
  branch: env.name === 'prod' ? 'main' : env.name,
  region: NEON_REGION,
  database: 'mpa',
  migratorRole: 'migrator',
  appRole: 'app_rw',
});
