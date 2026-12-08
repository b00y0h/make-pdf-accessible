import { describe, expect, it } from 'vitest';
import {
  ACCOUNTS,
  accountFor,
  accountOf,
  domainsFor,
  awsSliceNames,
  databaseFor,
  ENVIRONMENTS,
  environmentFor,
  r2BucketNames,
} from '../src/config.ts';

describe('accounts and environments (ADR-0010)', () => {
  it('puts dev and staging in the dev account and prod in the prod account', () => {
    expect(accountOf(ENVIRONMENTS.dev).accountId).toBe('403030570295');
    expect(accountOf(ENVIRONMENTS.staging).accountId).toBe('403030570295');
    expect(accountOf(ENVIRONMENTS.prod).accountId).toBe('774697187580');
  });

  it('rejects stages that are not an account or environment', () => {
    expect(() => accountFor('dev')).toThrow(/not an account/);
    expect(() => environmentFor('qa')).toThrow(/not an environment/);
    expect(accountFor('prod')).toBe(ACCOUNTS.prod);
  });

  it('pairs each AWS account with its own Cloudflare account (ADR-0013)', () => {
    expect(ACCOUNTS.nonprod.cloudflare.accountName).toBe('nonprod');
    expect(ACCOUNTS.prod.cloudflare.accountName).toBe('prod');
    for (const account of Object.values(ACCOUNTS)) {
      const id = account.cloudflare.accountId;
      if (id !== undefined) expect(id).toMatch(/^[0-9a-f]{32}$/);
    }
  });
});

describe('Cloudflare sizing', () => {
  it("defaults page concurrency to the PRD's numbers (50 Team, 200 Campus, 500 System)", () => {
    for (const env of Object.values(ENVIRONMENTS)) {
      expect(env.pageConcurrencyByTier).toMatchObject({
        team: 50,
        campus: 200,
        system: 500,
      });
    }
  });

  it('caps containers lower outside prod', () => {
    for (const [name, sizing] of Object.entries(ENVIRONMENTS.prod.containers)) {
      const dev =
        ENVIRONMENTS.dev.containers[
          name as keyof typeof ENVIRONMENTS.dev.containers
        ];
      expect(sizing.maxInstances).toBeGreaterThan(dev.maxInstances);
    }
  });

  it('never replaces every Container instance at once on a deploy', () => {
    for (const env of Object.values(ENVIRONMENTS)) {
      expect(env.containerRollout.strategy).toBe('rolling');
      expect(env.containerRollout.stepPercentage).toBeGreaterThan(0);
      expect(env.containerRollout.stepPercentage).toBeLessThanOrEqual(25);
    }
    expect(ENVIRONMENTS.prod.containerRollout.stepPercentage).toBe(10);
  });
});

describe('resource names', () => {
  it("names R2 buckets per environment within R2's 63-character limit", () => {
    for (const env of Object.values(ENVIRONMENTS)) {
      for (const name of Object.values(r2BucketNames(env))) {
        expect(name).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
        expect(name.startsWith(`pdf-accessibility-${env.name}-`)).toBe(true);
      }
    }
  });

  it('gives dev and staging their own AWS slice names in the shared dev account', () => {
    const dev = awsSliceNames(ENVIRONMENTS.dev);
    const staging = awsSliceNames(ENVIRONMENTS.staging);
    expect(dev.evidenceBucket).toBe(
      'pdf-accessibility-dev-evidence-403030570295'
    );
    expect(staging.evidenceBucket).not.toBe(dev.evidenceBucket);
    expect(staging.dataKeyAliasPrefix.startsWith(dev.dataKeyAliasPrefix)).toBe(
      false
    );
  });
});

describe('domains (AWS deployment Spec 3)', () => {
  it('serves the root and www in prod, with www redirecting', () => {
    const prod = domainsFor(ENVIRONMENTS.prod);
    expect(prod.marketingAliases).toEqual([
      'makepdfaccessible.com',
      'www.makepdfaccessible.com',
    ]);
    expect(prod.marketingRedirectHosts).toEqual(['www.makepdfaccessible.com']);
    expect(prod.api).toBe('api.makepdfaccessible.com');
  });

  it('prefixes every other environment so aliases never collide', () => {
    const dev = domainsFor(ENVIRONMENTS.dev);
    expect(dev.marketingAliases).toEqual(['dev.makepdfaccessible.com']);
    expect(dev.marketingRedirectHosts).toEqual([]);
    expect(dev.dashboard).toBe('dashboard-dev.makepdfaccessible.com');
    expect(domainsFor(ENVIRONMENTS.staging).api).toBe(
      'api-staging.makepdfaccessible.com'
    );
  });
});

describe('database (Neon, Enterprise Spec 1)', () => {
  it('gives dev and staging their own branch in the nonprod project, and prod its own project', () => {
    expect(databaseFor(ENVIRONMENTS.dev)).toMatchObject({
      project: 'pdf-accessibility-nonprod',
      branch: 'dev',
    });
    expect(databaseFor(ENVIRONMENTS.staging).branch).toBe('staging');
    expect(databaseFor(ENVIRONMENTS.prod)).toMatchObject({
      project: 'pdf-accessibility-prod',
      branch: 'main',
      region: 'aws-us-east-1',
    });
  });
});
