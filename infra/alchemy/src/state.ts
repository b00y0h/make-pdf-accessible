// The Alchemy state store of one environment (ADR-0012): a DynamoDB table, an S3 overflow bucket
// for large items, and a KMS key that encrypts both. src/runtime.ts passes `stateStoreOptions` to
// AWS.state(). Alchemy limits a store name to 20 characters, so the store is named `mpa-<env>`
// while the table keeps the name the ADRs give it, `alchemy-state-pdf-accessibility-<env>`. The
// derived names repeat the ones @alchemy.run/aws computes (lib/StateStore), which it does not
// export; test/state.test.ts checks them against it.
import { createHash } from "node:crypto";
import type { AccountConfig, EnvironmentConfig } from "./config.ts";
import { PROJECT } from "./config.ts";

const MAX_BUCKET_NAME = 63;

/** `stateName` is an environment (`dev`, `staging`, `prod`) or `account`. */
export const stateStoreName = (stateName: string) => `mpa-${stateName}`;
export const stateTableName = (stateName: string) => `alchemy-state-${PROJECT}-${stateName}`;

export const stateStoreOptions = (stateName: string) => ({
  name: stateStoreName(stateName),
  tableName: stateTableName(stateName),
});

/** Same rule as @alchemy.run/aws createOverflowBucketName: shortened with a hash past 63. */
export const overflowBucketName = (accountId: string, region: string, name: string) => {
  const suffix = `${accountId}-${region}-an`;
  const full = `alchemy-state-overflow-${name}-${suffix}`;
  if (full.length <= MAX_BUCKET_NAME) return full.toLowerCase();
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  const room = MAX_BUCKET_NAME - `alchemy-state-overflow--${hash}-${suffix}`.length;
  return `alchemy-state-overflow-${name.slice(0, Math.max(0, room)).replace(/-+$/, "")}-${hash}-${suffix}`
    .replace("--", "-")
    .toLowerCase();
};

export const stateResources = (env: EnvironmentConfig, account: AccountConfig) => {
  const name = stateStoreName(env.name);
  const table = stateTableName(env.name);
  return {
    table,
    tableArn: `arn:aws:dynamodb:${account.region}:${account.accountId}:table/${table}`,
    overflowBucket: overflowBucketName(account.accountId, account.region, name),
    // The S3 store Alchemy migrates from; it only checks whether the bucket exists.
    legacyBucket: `alchemy-state-${name}-${account.accountId}-${account.region}-an`.toLowerCase(),
    keyAlias: `alias/alchemy-state-${name}`,
  };
};

/**
 * What `alchemy plan` and `alchemy deploy` need from one environment's state store, and nothing
 * else: the table, the overflow bucket, a HEAD on the legacy bucket and the store's key. It
 * cannot reach another environment's store, including staging's in the dev account.
 */
export const stateAccessPolicy = (env: EnvironmentConfig, account: AccountConfig) => {
  const s = stateResources(env, account);
  return {
    Version: "2012-10-17" as const,
    Statement: [
      {
        Sid: "EnvironmentStateTable",
        Effect: "Allow" as const,
        Action: [
          "dynamodb:DescribeTable",
          "dynamodb:DescribeContinuousBackups",
          "dynamodb:GetItem",
          "dynamodb:BatchGetItem",
          "dynamodb:Query",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:BatchWriteItem",
          // Each item of the TransactWriteItems that takes a stage's lease.
          "dynamodb:ConditionCheckItem",
        ],
        Resource: [s.tableArn],
      },
      {
        Sid: "EnvironmentStateOverflowBucket",
        Effect: "Allow" as const,
        Action: [
          "s3:ListBucket",
          "s3:GetEncryptionConfiguration",
          "s3:GetBucketVersioning",
          "s3:GetBucketPublicAccessBlock",
          "s3:GetBucketOwnershipControls",
          "s3:GetBucketPolicy",
        ],
        Resource: [`arn:aws:s3:::${s.overflowBucket}`],
      },
      {
        Sid: "EnvironmentStateOverflowObjects",
        Effect: "Allow" as const,
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        Resource: [`arn:aws:s3:::${s.overflowBucket}/*`],
      },
      {
        Sid: "LegacyStateBucketExists",
        Effect: "Allow" as const,
        Action: ["s3:ListBucket"],
        Resource: [`arn:aws:s3:::${s.legacyBucket}`],
      },
      {
        Sid: "EnvironmentStateKey",
        Effect: "Allow" as const,
        Action: [
          "kms:Decrypt",
          "kms:Encrypt",
          "kms:GenerateDataKey",
          "kms:DescribeKey",
          "kms:GetKeyRotationStatus",
        ],
        Resource: ["*"],
        Condition: {
          "ForAnyValue:StringEquals": { "kms:ResourceAliases": s.keyAlias },
        },
      },
    ],
  };
};
