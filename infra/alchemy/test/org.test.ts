import { describe, expect, it } from 'vitest';
import type { PolicyStatement } from '@alchemy.run/aws/IAM';
import { ACCOUNTS } from '../src/config.ts';
import {
  ALLOWED_REGIONS,
  EXEMPT_PRINCIPALS,
  MEMBER_ACCOUNT_IDS,
  orgTrailArn,
  orgTrailBucketPolicy,
  SCP_MAX_CHARACTERS,
  SERVICE_CONTROL_POLICIES,
} from '../src/org.ts';

describe('organisation guardrails', () => {
  it('cover both workload accounts', () => {
    expect([...MEMBER_ACCOUNT_IDS].sort()).toEqual(
      [ACCOUNTS.nonprod.accountId, ACCOUNTS.prod.accountId].sort()
    );
  });

  it("keep every policy under AWS's size limit", () => {
    for (const scp of Object.values(SERVICE_CONTROL_POLICIES)) {
      const document = JSON.stringify({
        Version: '2012-10-17',
        Statement: scp.statements,
      });
      expect(document.length).toBeLessThan(SCP_MAX_CHARACTERS);
    }
  });

  it('refuse IAM users and keys for everyone', () => {
    const statement = SERVICE_CONTROL_POLICIES.DenyIamUsers.statements[0]!;
    expect(statement.Effect).toBe('Deny');
    expect(statement.Action).toContain('iam:CreateUser');
    expect(statement.Action).toContain('iam:CreateAccessKey');
    expect(statement.Condition).toBeUndefined();
  });

  it("allow the region everything runs in and Bedrock's US inference regions", () => {
    expect(ALLOWED_REGIONS).toContain('us-east-1');
    expect(ALLOWED_REGIONS).toEqual(
      expect.arrayContaining(['us-east-2', 'us-west-2'])
    );
    const statement = SERVICE_CONTROL_POLICIES.DenyOtherRegions.statements[0]!;
    expect(statement.NotAction).toEqual(
      expect.arrayContaining(['iam:*', 'sts:*', 'kms:*'])
    );
    expect(statement.NotAction).not.toContain('bedrock:*');
    expect(statement.NotAction).not.toContain('s3:*');
    expect(statement.Condition?.ArnNotLike).toEqual({
      'aws:PrincipalARN': [...EXEMPT_PRINCIPALS],
    });
  });

  it('refuse public S3 ACLs and removing public access blocks', () => {
    const [acls, blocks] = SERVICE_CONTROL_POLICIES.DenyPublicS3.statements as [
      PolicyStatement,
      PolicyStatement,
    ];
    expect(acls.Condition?.StringEquals?.['s3:x-amz-acl']).toContain(
      'public-read'
    );
    expect(blocks.Action).toContain('s3:DeleteBucketPublicAccessBlock');
  });

  it('let only this trail write to the trail bucket', () => {
    const arn = orgTrailArn('111111111111', 'us-east-1');
    const policy = orgTrailBucketPolicy('b', arn);
    for (const statement of policy.filter((s) => s.Effect === 'Allow')) {
      expect(statement.Condition?.StringEquals?.['aws:SourceArn']).toBe(arn);
    }
    expect(policy.some((s) => s.Sid === 'DenyInsecureTransport')).toBe(true);
  });
});
