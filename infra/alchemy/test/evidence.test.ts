import { describe, expect, it } from 'vitest';
import { awsSliceNames, ENVIRONMENTS } from '../src/config.ts';
import {
  evidenceBucketPolicy,
  evidenceLockConfiguration,
} from '../src/platform/evidence.ts';
import { workloadPolicy } from '../src/platform/roles-anywhere.ts';

describe('evidence packs (ADR-0004, Pipeline Spec 4)', () => {
  it('locks prod in compliance mode and dev and staging in governance mode', () => {
    expect(evidenceLockConfiguration(ENVIRONMENTS.prod).mode).toBe(
      'COMPLIANCE'
    );
    expect(evidenceLockConfiguration(ENVIRONMENTS.staging).mode).toBe(
      'GOVERNANCE'
    );
    expect(evidenceLockConfiguration(ENVIRONMENTS.dev).mode).toBe('GOVERNANCE');
  });

  it('keeps packs for three years by default', () => {
    for (const env of Object.values(ENVIRONMENTS)) {
      expect(evidenceLockConfiguration(env).days).toBe('1095 days');
    }
  });

  it('refuses plain-HTTP access to the bucket', () => {
    const [statement] = evidenceBucketPolicy('b');
    expect(statement?.Effect).toBe('Deny');
    expect(statement?.Condition).toEqual({
      Bool: { 'aws:SecureTransport': 'false' },
    });
  });

  it('lets the pipeline set retention on its own puts but never bypass or shorten it', () => {
    const statements = workloadPolicy(ENVIRONMENTS.prod, 'pipeline').Statement;
    const actions = statements.flatMap((s) => s.Action);
    expect(actions).toContain('s3:PutObjectRetention');
    expect(actions).not.toContain('s3:BypassGovernanceRetention');
    expect(actions).not.toContain('s3:DeleteObjectVersion');
    expect(actions).not.toContain('s3:PutBucketObjectLockConfiguration');
    const list = statements.find((s) => s.Sid === 'ListEvidence');
    const names = awsSliceNames(ENVIRONMENTS.prod);
    expect(list?.Resource).toEqual([
      `arn:aws:s3:::${names.evidenceBucket}`,
      `arn:aws:s3:::${names.auditExportBucket}`,
    ]);
  });

  it('lets the API read packs but not write them', () => {
    const actions = workloadPolicy(ENVIRONMENTS.prod, 'api').Statement.flatMap(
      (s) => s.Action
    );
    expect(actions).toContain('s3:GetObject');
    expect(actions).not.toContain('s3:PutObject');
  });
});
