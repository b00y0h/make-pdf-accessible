// Organisation guardrails (ADR-0010, AWS Deployment Spec 7), deployed from the management
// account, never by CI:
//
//   - service control policies on the dev and prod accounts: no IAM users or access keys, no
//     public S3, no regions outside the US ones we use (src/org.ts)
//   - an organisation CloudTrail trail, multi-region, with log file validation, delivering to a
//     bucket in the management account until a security account exists
//
// SCPs never apply to the management account itself. The organisation must already exist with
// all features on; this stack adopts its root and does not move accounts between OUs.
//
//   ORG_MANAGEMENT_ACCOUNT_ID=<id> pnpm alchemy plan   --config stacks/org.ts --stage org --profile <management>
//   ORG_MANAGEMENT_ACCOUNT_ID=<id> pnpm alchemy deploy --config stacks/org.ts --stage org --profile <management>
import * as AWS from '@alchemy.run/aws';
import * as Alchemy from 'alchemy';
import { Stage } from 'alchemy/Stage';
import * as Effect from 'effect/Effect';
import {
  MEMBER_ACCOUNT_IDS,
  ORG_MANAGEMENT_ACCOUNT_ID,
  ORG_TRAIL_RETENTION_DAYS,
  orgTrailArn,
  orgTrailBucketName,
  orgTrailBucketPolicy,
  orgTrailName,
  SERVICE_CONTROL_POLICIES,
} from '../src/org.ts';
import { assertAccount, isOffline, stackOptions } from '../src/runtime.ts';
import { costTags } from '../src/tags.ts';

/** The account an offline plan pretends to manage the organisation from. */
const OFFLINE_MANAGEMENT_ACCOUNT_ID = '111111111111';
const REGION = 'us-east-1';

const managementAccountId =
  ORG_MANAGEMENT_ACCOUNT_ID ??
  (isOffline ? OFFLINE_MANAGEMENT_ACCOUNT_ID : undefined);

export default Alchemy.Stack(
  'Org',
  stackOptions({
    stateName: 'org',
    accountId: managementAccountId ?? OFFLINE_MANAGEMENT_ACCOUNT_ID,
    region: REGION,
  }),
  Effect.gen(function* () {
    const stage = yield* Stage;
    if (stage !== 'org') {
      return yield* Effect.die(
        new Error(`The org stack deploys with --stage org, not "${stage}".`)
      );
    }
    if (managementAccountId === undefined) {
      return yield* Effect.die(
        new Error(
          "Set ORG_MANAGEMENT_ACCOUNT_ID to the management account's id (aws sts get-caller-identity with its profile)."
        )
      );
    }
    yield* assertAccount(managementAccountId);

    const tags = (extra: Record<string, string> = {}) =>
      costTags(
        {
          environment: 'org',
          costCenter: 'CC-ORG-001',
          service: 'org',
          component: 'security',
        },
        extra
      );

    // The existing root; turning on SCPs there is what lets the policies below take effect.
    const root = yield* AWS.Organizations.Root('Root', {});
    yield* AWS.Organizations.RootPolicyType('ServiceControlPolicies', {
      rootId: root.rootId,
      policyType: 'SERVICE_CONTROL_POLICY',
    }).pipe(Alchemy.RemovalPolicy.protect());

    const policyIds: Record<string, unknown> = {};
    for (const [id, scp] of Object.entries(SERVICE_CONTROL_POLICIES)) {
      const policy = yield* AWS.Organizations.Policy(id, {
        name: scp.name,
        description: scp.description,
        type: 'SERVICE_CONTROL_POLICY',
        document: { Version: '2012-10-17', Statement: [...scp.statements] },
        tags: tags(),
      });
      for (const accountId of MEMBER_ACCOUNT_IDS) {
        yield* AWS.Organizations.PolicyAttachment(`${id}-${accountId}`, {
          policyId: policy.policyId,
          targetId: accountId,
        });
      }
      policyIds[id] = policy.policyId;
    }

    // An organisation trail needs CloudTrail trusted in the organisation.
    yield* AWS.Organizations.TrustedServiceAccess('CloudTrailAccess', {
      servicePrincipal: 'cloudtrail.amazonaws.com',
    }).pipe(Alchemy.RemovalPolicy.protect());

    const bucketName = orgTrailBucketName(managementAccountId);
    const trailArn = orgTrailArn(managementAccountId, REGION);
    const bucket = yield* AWS.S3.Bucket('OrgTrailBucket', {
      bucketName,
      versioning: 'Enabled',
      encryption: { sseAlgorithm: 'AES256' },
      publicAccessBlock: {
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: true,
        restrictPublicBuckets: true,
      },
      objectOwnership: 'BucketOwnerEnforced',
      policy: orgTrailBucketPolicy(bucketName, trailArn),
      lifecycleRules: [
        {
          ID: 'expire-trail-logs',
          Status: 'Enabled',
          Filter: { Prefix: '' },
          Expiration: { Days: ORG_TRAIL_RETENTION_DAYS },
          NoncurrentVersionExpiration: { NoncurrentDays: 30 },
        },
      ],
      forceDestroy: false,
      tags: tags({ Name: bucketName }),
    }).pipe(Alchemy.RemovalPolicy.protect());

    const trail = yield* AWS.CloudTrail.Trail('OrgTrail', {
      trailName: orgTrailName,
      s3BucketName: bucket.bucketName,
      isOrganizationTrail: true,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableLogFileValidation: true,
      isLogging: true,
      tags: tags({ Name: orgTrailName }),
    }).pipe(Alchemy.RemovalPolicy.protect());

    return {
      rootId: root.rootId,
      policyIds,
      trailArn: trail.trailArn,
      trailBucket: bucketName,
    };
  })
);
