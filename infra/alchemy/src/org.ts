// The AWS Organizations guardrails (ADR-0010, AWS Deployment Spec 7): service control policies
// on the member accounts and an organisation CloudTrail trail. stacks/org.ts deploys them from
// the management account (`reversetype`); everything here is pure so the tests can read it.
import type { PolicyStatement } from '@alchemy.run/aws/IAM';
import { ACCOUNTS, PROJECT } from './config.ts';

/**
 * The organisation's management account. Its id is not a secret but is not known to the repo
 * yet: set ORG_MANAGEMENT_ACCOUNT_ID (Bob's `aws sts get-caller-identity` with the management
 * profile), or record it here once known. Offline plans use a stand-in.
 */
export const ORG_MANAGEMENT_ACCOUNT_ID: string | undefined =
  process.env.ORG_MANAGEMENT_ACCOUNT_ID || undefined;

/** The workload accounts the policies apply to: dev (dev, staging) and prod. */
export const MEMBER_ACCOUNT_IDS = [
  ACCOUNTS.nonprod.accountId,
  ACCOUNTS.prod.accountId,
] as const;

/**
 * Regions any member account may use. us-east-1 holds everything we run; us-east-2 and
 * us-west-2 are where Bedrock's `us.` cross-region inference profiles may send a request, and an
 * SCP that denies a destination region makes those calls fail.
 */
export const ALLOWED_REGIONS = ['us-east-1', 'us-east-2', 'us-west-2'] as const;

/**
 * Principals the guardrails never stop: the role an administrator assumes from the management
 * account, and Identity Center administrators (break glass, and turning on the account-wide S3
 * public access block by hand).
 */
export const EXEMPT_PRINCIPALS = [
  'arn:aws:iam::*:role/OrganizationAccountAccessRole',
  'arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_AdministratorAccess_*',
] as const;

const exempt = {
  ArnNotLike: { 'aws:PrincipalARN': [...EXEMPT_PRINCIPALS] },
};

/** No IAM users or long-lived keys: people sign in with Identity Center, CI with OIDC, Cloudflare workloads with Roles Anywhere. */
export const denyIamUsers: PolicyStatement[] = [
  {
    Sid: 'DenyIamUsersAndKeys',
    Effect: 'Deny',
    Action: [
      'iam:CreateUser',
      'iam:CreateAccessKey',
      'iam:CreateLoginProfile',
      'iam:UpdateLoginProfile',
    ],
    Resource: '*',
  },
];

const PUBLIC_ACLS = ['public-read', 'public-read-write', 'authenticated-read'];

/**
 * No public S3. ACL grants to everyone are refused, and nobody but an exempt administrator may
 * remove a bucket's public access block or change the account-wide one. (An SCP cannot read a
 * bucket policy, so a public policy is stopped by the public access blocks our buckets set.)
 */
export const denyPublicS3: PolicyStatement[] = [
  {
    Sid: 'DenyPublicAcls',
    Effect: 'Deny',
    Action: [
      's3:CreateBucket',
      's3:PutBucketAcl',
      's3:PutObject',
      's3:PutObjectAcl',
    ],
    Resource: '*',
    Condition: { StringEquals: { 's3:x-amz-acl': PUBLIC_ACLS } },
  },
  {
    Sid: 'DenyRemovingPublicAccessBlocks',
    Effect: 'Deny',
    Action: [
      's3:DeleteBucketPublicAccessBlock',
      's3:PutAccountPublicAccessBlock',
      's3:DeleteAccountPublicAccessBlock',
    ],
    Resource: '*',
    Condition: exempt,
  },
];

/**
 * Global services, which answer in us-east-1 whatever region is asked: the region rule leaves
 * them alone (AWS's example region-deny policy).
 */
export const GLOBAL_SERVICE_ACTIONS = [
  'a4b:*',
  'account:*',
  'acm:*',
  'aws-marketplace-management:*',
  'aws-marketplace:*',
  'aws-portal:*',
  'billing:*',
  'budgets:*',
  'ce:*',
  'cloudfront:*',
  'config:*',
  'cur:*',
  'directconnect:*',
  'ec2:DescribeRegions',
  'fms:*',
  'globalaccelerator:*',
  'health:*',
  'iam:*',
  'importexport:*',
  'kms:*',
  'networkmanager:*',
  'organizations:*',
  'payments:*',
  'pricing:*',
  'route53:*',
  'route53domains:*',
  's3:GetAccountPublic*',
  's3:ListAllMyBuckets',
  's3:PutAccountPublic*',
  'shield:*',
  'sso:*',
  'sts:*',
  'support:*',
  'tax:*',
  'trustedadvisor:*',
  'waf-regional:*',
  'waf:*',
  'wafv2:*',
  'wellarchitected:*',
] as const;

/** Nothing outside ALLOWED_REGIONS, so data stays in the US (the HECVAT residency answer). */
export const denyOtherRegions: PolicyStatement[] = [
  {
    Sid: 'DenyOutsideAllowedRegions',
    Effect: 'Deny',
    NotAction: [...GLOBAL_SERVICE_ACTIONS],
    Resource: '*',
    Condition: {
      StringNotEquals: { 'aws:RequestedRegion': [...ALLOWED_REGIONS] },
      ...exempt,
    },
  },
];

export const SERVICE_CONTROL_POLICIES = {
  DenyIamUsers: {
    name: `${PROJECT}-deny-iam-users`,
    description:
      'No IAM users, access keys or console passwords in workload accounts',
    statements: denyIamUsers,
  },
  DenyPublicS3: {
    name: `${PROJECT}-deny-public-s3`,
    description: 'No public S3 ACLs; public access blocks stay on',
    statements: denyPublicS3,
  },
  DenyOtherRegions: {
    name: `${PROJECT}-deny-other-regions`,
    description: `Only ${ALLOWED_REGIONS.join(', ')} (global services excepted)`,
    statements: denyOtherRegions,
  },
} as const;

/** AWS refuses a service control policy longer than this many characters. */
export const SCP_MAX_CHARACTERS = 5120;

export const orgTrailName = `${PROJECT}-org-trail`;
export const orgTrailBucketName = (managementAccountId: string) =>
  `${PROJECT}-org-trail-${managementAccountId}`;
export const orgTrailArn = (managementAccountId: string, region: string) =>
  `arn:aws:cloudtrail:${region}:${managementAccountId}:trail/${orgTrailName}`;

/** Days the organisation trail's logs are kept (SOC 2 and HECVAT ask for at least a year). */
export const ORG_TRAIL_RETENTION_DAYS = 400;

/** CloudTrail may write the trail's logs, for this trail only; nobody may read them in plain HTTP. */
export const orgTrailBucketPolicy = (
  bucketName: string,
  trailArn: string
): PolicyStatement[] => [
  {
    Sid: 'CloudTrailAclCheck',
    Effect: 'Allow',
    Principal: { Service: 'cloudtrail.amazonaws.com' },
    Action: ['s3:GetBucketAcl'],
    Resource: [`arn:aws:s3:::${bucketName}`],
    Condition: { StringEquals: { 'aws:SourceArn': trailArn } },
  },
  {
    Sid: 'CloudTrailWrite',
    Effect: 'Allow',
    Principal: { Service: 'cloudtrail.amazonaws.com' },
    Action: ['s3:PutObject'],
    Resource: [`arn:aws:s3:::${bucketName}/AWSLogs/*`],
    Condition: {
      StringEquals: {
        'aws:SourceArn': trailArn,
        's3:x-amz-acl': 'bucket-owner-full-control',
      },
    },
  },
  {
    Sid: 'DenyInsecureTransport',
    Effect: 'Deny',
    Principal: '*',
    Action: ['s3:*'],
    Resource: [`arn:aws:s3:::${bucketName}`, `arn:aws:s3:::${bucketName}/*`],
    Condition: { Bool: { 'aws:SecureTransport': 'false' } },
  },
];
