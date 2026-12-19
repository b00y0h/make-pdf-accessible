import { describe, expect, it } from 'vitest';
import {
  awsSliceNames,
  ENVIRONMENTS,
  ROLES_ANYWHERE_PROFILE_IDS,
  rolesAnywhereRuntime,
} from '../src/config.ts';
import {
  databaseUrlsFromEnv,
  hyperdriveOrigin,
  pipelineAwsBindings,
  pipelineEvidenceVars,
  pipelineVars,
  SCHEDULE_CRONS,
  stripeSecretsFromEnv,
  turnstileDomains,
} from '../src/platform/pipeline.ts';
import * as Redacted from 'effect/Redacted';

describe('pipeline database URLs', () => {
  it('reads both app URLs from the environment', () => {
    expect(
      databaseUrlsFromEnv({
        DATABASE_APP_URL: ' postgresql://app_rw:x@ep-a.neon.tech/mpa ',
        DATABASE_APP_POOLED_URL:
          'postgresql://app_rw:x@ep-a-pooler.neon.tech/mpa',
      })
    ).toEqual({
      direct: 'postgresql://app_rw:x@ep-a.neon.tech/mpa',
      pooled: 'postgresql://app_rw:x@ep-a-pooler.neon.tech/mpa',
    });
  });

  it('uses a placeholder only for an offline plan', () => {
    const offline = databaseUrlsFromEnv({
      MPA_AWS_ENDPOINT: 'http://127.0.0.1:5000',
    });
    expect(offline.direct).toContain('db.invalid');
    expect(() => databaseUrlsFromEnv({})).toThrow(/mpa-db app-env/);
    expect(() =>
      databaseUrlsFromEnv({ DATABASE_APP_URL: 'postgresql://a@b/c' })
    ).toThrow();
  });
});

describe('Hyperdrive origin', () => {
  it('splits a Postgres URL and decodes its parts', () => {
    expect(
      hyperdriveOrigin(
        'postgresql://app_rw:p%2Fw%3D@ep-a.neon.tech/mpa?sslmode=require'
      )
    ).toEqual({
      scheme: 'postgres',
      host: 'ep-a.neon.tech',
      port: 5432,
      database: 'mpa',
      user: 'app_rw',
      password: 'p/w=',
    });
    expect(hyperdriveOrigin('postgres://u:p@h:6543/db').port).toBe(6543);
  });

  it('refuses anything but Postgres', () => {
    expect(() => hyperdriveOrigin('mysql://u:p@h/db')).toThrow(/postgresql/);
  });
});

describe('pipeline vars', () => {
  it('calls Claude on Bedrock only where the environment has Bedrock access', () => {
    for (const env of [ENVIRONMENTS.dev, ENVIRONMENTS.staging]) {
      expect(pipelineVars(env).ALT_TEXT_MODE).toBe('bedrock');
      expect(pipelineVars(env).QA_MODE).toBe('bedrock');
    }
    const prod = pipelineVars(ENVIRONMENTS.prod);
    expect(prod.ALT_TEXT_MODE).toBe('stub');
    expect(prod.QA_MODE).toBe('rules');
    for (const name of ['dev', 'staging', 'prod'] as const) {
      const vars = pipelineVars(ENVIRONMENTS[name]);
      for (const model of [
        vars.BEDROCK_MODEL_ALT_TEXT,
        vars.BEDROCK_MODEL_SEMANTIC_QA,
        vars.BEDROCK_MODEL_CLASSIFY,
      ]) {
        expect(model).toMatch(/^us\.anthropic\./);
      }
    }
  });

  it('passes the environment settings', () => {
    const vars = pipelineVars(ENVIRONMENTS.dev);
    expect(vars.ENVIRONMENT).toBe('dev');
    expect(vars.EVIDENCE_ENABLED).toBe('0');
    expect(JSON.parse(vars.PAGE_CONCURRENCY_BY_TIER)).toEqual(
      ENVIRONMENTS.dev.pageConcurrencyByTier
    );
  });
});

describe('pipeline evidence', () => {
  it('signs and locks packs in dev and staging, in their own bucket and key', () => {
    for (const env of [ENVIRONMENTS.dev, ENVIRONMENTS.staging]) {
      const names = awsSliceNames(env);
      expect(pipelineEvidenceVars(env)).toEqual({
        EVIDENCE_ENABLED: '1',
        EVIDENCE_BUCKET: names.evidenceBucket,
        EVIDENCE_KMS_KEY_ID: names.evidenceSigningKeyAlias,
        EVIDENCE_OBJECT_LOCK_MODE: 'GOVERNANCE',
        EVIDENCE_RETENTION_DAYS: '1095',
        AUDIT_EXPORT_BUCKET: names.auditExportBucket,
        DATA_KEY_ALIAS_PREFIX: names.dataKeyAliasPrefix,
        R2_SSEC: '1',
      });
    }
  });

  it('stays off in prod until launch (compliance mode cannot be undone)', () => {
    expect(pipelineEvidenceVars(ENVIRONMENTS.prod)).toEqual({});
  });
});

describe('pipeline schedules', () => {
  it('runs the re-crawl cron once an hour, off the hour', () => {
    expect(SCHEDULE_CRONS).toEqual(['17 * * * *']);
  });
});

describe('pipeline Stripe secrets', () => {
  it('binds nothing without a key, and the webhook secret only with one', () => {
    expect(stripeSecretsFromEnv({})).toEqual({});
    expect(stripeSecretsFromEnv({ STRIPE_WEBHOOK_SECRET: 'whsec_x' })).toEqual(
      {}
    );
    const both = stripeSecretsFromEnv({
      STRIPE_SECRET_KEY: ' sk_test_x ',
      STRIPE_WEBHOOK_SECRET: 'whsec_x',
    });
    expect(Object.keys(both).sort()).toEqual([
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
    ]);
    expect(Redacted.value(both.STRIPE_SECRET_KEY!)).toBe('sk_test_x');
  });
});

describe('pipeline AWS credentials (Roles Anywhere)', () => {
  it('gives dev the workload certificate bindings and ARNs', () => {
    const runtime = rolesAnywhereRuntime(ENVIRONMENTS.dev, 'pipeline');
    expect(runtime).toEqual({
      storeId: '491e413b219a45b0a5877dc99d464f89',
      certSecret: 'pdf-accessibility-dev-pipeline-roles-anywhere-cert',
      keySecret: 'pdf-accessibility-dev-pipeline-roles-anywhere-key',
      region: 'us-east-1',
      trustAnchorArn:
        'arn:aws:rolesanywhere:us-east-1:403030570295:trust-anchor/6fd0f203-d672-4782-ba44-1c5ab5acb748',
      profileArn:
        'arn:aws:rolesanywhere:us-east-1:403030570295:profile/906d8937-2f84-4f6e-a38d-dd08753caee9',
      roleArn:
        'arn:aws:iam::403030570295:role/pdf-accessibility-dev-pipeline-workload',
    });
    const bindings = pipelineAwsBindings(ENVIRONMENTS.dev);
    expect(Object.keys(bindings).sort()).toEqual([
      'AWS_RA_CERT',
      'AWS_RA_KEY',
      'AWS_RA_PROFILE_ARN',
      'AWS_RA_ROLE_ARN',
      'AWS_RA_TRUST_ANCHOR_ARN',
      'AWS_REGION',
    ]);
  });

  it('gives prod its own account, store and role', () => {
    expect(rolesAnywhereRuntime(ENVIRONMENTS.prod, 'pipeline')).toMatchObject({
      storeId: '12bc57ea55e24d1b9072e0ce5d30a3d5',
      trustAnchorArn:
        'arn:aws:rolesanywhere:us-east-1:774697187580:trust-anchor/372c0320-a216-45c0-af1c-374751baf291',
      roleArn:
        'arn:aws:iam::774697187580:role/pdf-accessibility-prod-pipeline-workload',
    });
  });

  it('binds staging to its own profile in the nonprod account', () => {
    expect(
      rolesAnywhereRuntime(ENVIRONMENTS.staging, 'pipeline')
    ).toMatchObject({
      profileArn:
        'arn:aws:rolesanywhere:us-east-1:403030570295:profile/a26b0101-a1bb-4000-bf9f-18676005ca8a',
      roleArn:
        'arn:aws:iam::403030570295:role/pdf-accessibility-staging-pipeline-workload',
    });
  });

  it('binds nothing where the profile ids are not recorded yet', () => {
    const recorded = ROLES_ANYWHERE_PROFILE_IDS.staging;
    delete ROLES_ANYWHERE_PROFILE_IDS.staging;
    try {
      expect(
        rolesAnywhereRuntime(ENVIRONMENTS.staging, 'pipeline')
      ).toBeUndefined();
      expect(pipelineAwsBindings(ENVIRONMENTS.staging)).toEqual({});
    } finally {
      ROLES_ANYWHERE_PROFILE_IDS.staging = recorded;
    }
  });
});

describe('the free crawl Turnstile widget', () => {
  it('runs on the marketing site of each environment', () => {
    expect(turnstileDomains(ENVIRONMENTS.prod)).toEqual([
      'makepdfaccessible.com',
      'www.makepdfaccessible.com',
    ]);
    expect(turnstileDomains(ENVIRONMENTS.staging)).toEqual([
      'pdf-accessibility-staging-marketing.pdf-accessible-nonprod.workers.dev',
    ]);
  });
});
