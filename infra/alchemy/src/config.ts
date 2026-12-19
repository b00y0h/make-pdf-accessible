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
   * Page steps in flight per job, by tenant tier, for a job split before the Worker read
   * `plan_limits.page_concurrency` (services/db 0016, the source now; keep the two equal).
   * Pipeline specs, ADR-0002.
   */
  readonly pageConcurrencyByTier: Readonly<Record<Tier, number>>;
  /** Instance size and ceiling for each Container class. */
  readonly containers: Readonly<Record<ContainerName, ContainerSizing>>;
  /**
   * Whether the pipeline's AI steps call Claude on Bedrock (ADR-0011): figure alt text
   * (ALT_TEXT_MODE "bedrock", else the free "stub") and semantic QA of headings, tables and
   * reading order (QA_MODE "bedrock", else deterministic "rules"). Needs Bedrock model access
   * and quotas in the environment's AWS account; GET /v1/diag/bedrock and the post-deploy smoke
   * test prove them.
   */
  readonly bedrockAiSteps: boolean;
  /**
   * How a deploy replaces Container instances. Rolling, never all at once: each step's
   * instances get SIGTERM and drain (finish running requests, mpa_*.drain) before the next
   * step, so work keeps a running instance to go to throughout a deploy.
   */
  /**
   * Where customer data may be stored and processed (Bob, 2026-12-10: guarantee the US in
   * production; staging matches so it proves the same setup). Set on the R2 buckets, the
   * Workflows, the job-events Queue and the Containers. Cloudflare fixes it when each is
   * created, so changing it replaces them. Unset (dev): no restriction.
   */
  readonly jurisdiction?: 'us';
  readonly containerRollout: {
    readonly strategy: 'rolling';
    /** Share of instances replaced per step. */
    readonly stepPercentage: number;
  };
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
  /**
   * Emails to customers about their account, such as jobs waiting their turn (workers/pipeline
   * notify.ts). `from` must be on this account's Email Sending domain, so, like leadAlerts,
   * only prod has it; elsewhere notices are logged, not sent.
   */
  readonly customerEmail?: {
    readonly from: string;
  };
  /**
   * Operator keys for starting prospect crawls without a browser (workers/pipeline
   * prospects.ts, POST /v1/prospects): `<sha256 hex of the key>=<address for its results
   * notices>`. Only the hash is here; the key itself is kept where the crawls are started
   * from, such as a cloud environment's network secrets. Remove a line to revoke its key.
   */
  readonly operatorKeys?: readonly string[];
  /**
   * System-tier tenants with a dedicated KMS key for their data keys (ADR-0008 layer 3), by
   * tenant id. Deploying the platform stack creates `<dataKeyAliasPrefix>tenant-<id>` for each;
   * a platform operator then points the tenant at it (PUT /v1/admin/tenants/:id/data-key on
   * the auth Worker). Remove an id only after that tenant has moved off the key.
   */
  readonly systemTenantKeys?: readonly string[];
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

// Cloudflare Web Analytics, loaded by the marketing site's JS snippet (apps/marketing
// src/components/CloudflareAnalytics.tsx): the beacon script and the endpoint it reports to.
export const CLOUDFLARE_WEB_ANALYTICS_CSP = {
  connectSrc: ['https://cloudflareinsights.com'],
  frameSrc: [],
  scriptSrc: ['https://static.cloudflareinsights.com'],
} as const;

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
    // Off until Bedrock answers in 403030570295: on 2026-12-19, after AWS said access was
    // granted, the Container's calls still got 403 "not available for this account" for Opus,
    // Sonnet and Haiku 5.5. Turn on again once GET /v1/diag/bedrock passes (Bedrock check workflow).
    bedrockAiSteps: false,
    containerRollout: { strategy: 'rolling', stepPercentage: 25 },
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
    bedrockAiSteps: false,
    jurisdiction: 'us',
    containerRollout: { strategy: 'rolling', stepPercentage: 25 },
    evidenceObjectLockMode: 'GOVERNANCE',
    evidenceRetentionDays: DEFAULT_EVIDENCE_RETENTION_DAYS,
  },
  prod: {
    name: 'prod',
    account: 'prod',
    costCenter: 'CC-PRD-001',
    dataSensitivity: 'confidential',
    marketingCsp: CLOUDFLARE_WEB_ANALYTICS_CSP,
    pageConcurrencyByTier: pageConcurrency,
    containers: containersFor(10),
    // Off until the prod account (774697187580) has its own Bedrock access and quotas.
    bedrockAiSteps: false,
    jurisdiction: 'us',
    // Smaller steps in prod: a tenth of the instances drain at a time.
    containerRollout: { strategy: 'rolling', stepPercentage: 10 },
    evidenceObjectLockMode: 'COMPLIANCE',
    evidenceRetentionDays: DEFAULT_EVIDENCE_RETENTION_DAYS,
    // Sent from the Email Sending subdomain to the team inbox (Email Routing forwards hello@).
    leadAlerts: {
      from: 'leads@mail.makepdfaccessible.com',
      to: ['hello@makepdfaccessible.com'],
    },
    customerEmail: { from: 'notices@mail.makepdfaccessible.com' },
    // Claude's prospect crawls (made by Bob 2026-12-18); results notices go to the team inbox.
    operatorKeys: [
      'af30b7dfebaa350563335ae5a2be29c5d3f23c2656f0fc3df153c93a18864b01=hello@makepdfaccessible.com',
    ],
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
    // The pipeline Worker in prod: the jobs API, sign-in, checkout and WordPress connect.
    app: isProduction ? `app.${ROOT_DOMAIN}` : `app-${env.name}.${ROOT_DOMAIN}`,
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
/**
 * The pipeline Worker's public origin: the app (sign-in, dashboard, checkout, the jobs API)
 * and the marketing site's free crawls. Empty in nonprod until the account's workers.dev
 * subdomain is recorded.
 */
export const pipelinePublicUrl = (env: EnvironmentConfig): string => {
  if (env.account === 'prod') return `https://${domainsFor(env).app}`;
  const host = accountOf(env).cloudflare.workersDevSubdomain;
  return host ? `https://${namePrefix(env)}-pipeline.${host}.workers.dev` : '';
};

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

/** The Cloudflare Secrets Store of each account (one per account; created by roles-anywhere-ca.sh). */
export const SECRETS_STORE_IDS: Record<AccountName, string> = {
  nonprod: '491e413b219a45b0a5877dc99d464f89',
  prod: '12bc57ea55e24d1b9072e0ce5d30a3d5',
};

/** The issuing CA's trust anchor in each account (account stack output). */
export const ROLES_ANYWHERE_ISSUING_TRUST_ANCHOR_IDS: Record<
  AccountName,
  string
> = {
  nonprod: '6fd0f203-d672-4782-ba44-1c5ab5acb748',
  prod: '372c0320-a216-45c0-af1c-374751baf291',
};

/**
 * Roles Anywhere profile ids per environment and workload (platform stack output `rolesAnywhere`).
 * A workload gets AWS credentials only where its profile is recorded here; add an environment's
 * ids after its first platform deploy.
 */
export const ROLES_ANYWHERE_PROFILE_IDS: Partial<
  Record<EnvironmentName, Partial<Record<'pipeline' | 'api' | 'edge', string>>>
> = {
  dev: {
    pipeline: '906d8937-2f84-4f6e-a38d-dd08753caee9',
    api: '55207ac6-a3fc-46bc-a592-0e702c771396',
    edge: 'c032e21c-9433-4e66-96e7-e13de4b405a1',
  },
  staging: {
    pipeline: 'a26b0101-a1bb-4000-bf9f-18676005ca8a',
    api: '698d4d7e-4691-4c10-8c71-2d96d9cfe488',
    edge: '1efd5a1b-697c-4d34-9dea-7ae6a4c1853b',
  },
  prod: {
    pipeline: '0a9608cd-a968-43ac-ba29-ed68125baea8',
    api: '8bd2e092-6f2f-40d0-92a6-986a22b0c2d2',
    edge: '22e8f1dd-75b3-4f86-9766-fd8f8004e5a8',
  },
};

/**
 * What a workload needs at run time to exchange its certificate for AWS credentials: the Secrets
 * Store secrets the renewal workflow writes, and the ARNs aws_signing_helper takes. Undefined
 * until the environment's profile ids are recorded above.
 */
export const rolesAnywhereRuntime = (
  env: EnvironmentConfig,
  workload: 'pipeline' | 'api' | 'edge'
) => {
  const profileId = ROLES_ANYWHERE_PROFILE_IDS[env.name]?.[workload];
  if (!profileId) return undefined;
  const account = accountOf(env);
  const arn = (service: string, resource: string) =>
    `arn:aws:${service}:${account.region}:${account.accountId}:${resource}`;
  const secret = `${namePrefix(env)}-${workload}-roles-anywhere`;
  return {
    storeId: SECRETS_STORE_IDS[account.name],
    certSecret: `${secret}-cert`,
    keySecret: `${secret}-key`,
    region: account.region,
    trustAnchorArn: arn(
      'rolesanywhere',
      `trust-anchor/${ROLES_ANYWHERE_ISSUING_TRUST_ANCHOR_IDS[account.name]}`
    ),
    profileArn: arn('rolesanywhere', `profile/${profileId}`),
    roleArn: `arn:aws:iam::${account.accountId}:role/${namePrefix(env)}-${workload}-workload`,
  };
};

/**
 * The auth Worker's SAML service provider key and certificate in the account's Secrets Store
 * (created by scripts/saml-sp-key.sh, which every pipeline deploy runs with `ensure`).
 */
export const samlSpSecrets = (env: EnvironmentConfig) => ({
  storeId: SECRETS_STORE_IDS[accountOf(env).name],
  keySecret: `${namePrefix(env)}-saml-sp-key`,
  certSecret: `${namePrefix(env)}-saml-sp-cert`,
});
