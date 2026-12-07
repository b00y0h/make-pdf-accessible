import { describe, expect, it } from 'vitest';
import { ENVIRONMENTS } from '../src/config.ts';
import {
  databaseUrlsFromEnv,
  hyperdriveOrigin,
  pipelineVars,
  SCHEDULE_CRONS,
  stripeSecretsFromEnv,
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
  it('keeps deployed stages free of paid model calls', () => {
    const vars = pipelineVars(ENVIRONMENTS.dev);
    expect(vars.ENVIRONMENT).toBe('dev');
    expect(vars.ALT_TEXT_MODE).toBe('stub');
    expect(vars.EVIDENCE_ENABLED).toBe('0');
    expect(JSON.parse(vars.PAGE_CONCURRENCY_BY_TIER)).toEqual(
      ENVIRONMENTS.dev.pageConcurrencyByTier
    );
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
