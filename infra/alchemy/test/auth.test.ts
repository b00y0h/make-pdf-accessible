import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ENVIRONMENTS,
  SECRETS_STORE_IDS,
  samlSpSecrets,
} from '../src/config.ts';
import {
  authDatabaseUrlFromEnv,
  authPublicUrl,
  authTrustedOrigins,
  authVars,
  cookieDomain,
  platformAdminVars,
} from '../src/platform/auth.ts';
import { appDomain, pipelinePublicUrl } from '../src/platform/pipeline.ts';

describe('auth Worker', () => {
  it('names platform operators only from the deploy environment', () => {
    expect(platformAdminVars({})).toEqual({});
    expect(platformAdminVars({ PLATFORM_ADMIN_EMAILS: ' , nope ' })).toEqual(
      {}
    );
    expect(
      platformAdminVars({
        PLATFORM_ADMIN_EMAILS: ' Ops@Example.com ,b@example.com',
      })
    ).toEqual({ PLATFORM_ADMIN_EMAILS: 'ops@example.com,b@example.com' });
  });

  it('reads the auth_rw URL from the environment', () => {
    expect(
      authDatabaseUrlFromEnv({
        DATABASE_AUTH_URL: ' postgresql://auth_rw:x@ep-a.neon.tech/mpa ',
      })
    ).toBe('postgresql://auth_rw:x@ep-a.neon.tech/mpa');
    expect(
      authDatabaseUrlFromEnv({ MPA_AWS_ENDPOINT: 'http://127.0.0.1:5000' })
    ).toContain('db.invalid');
    expect(() => authDatabaseUrlFromEnv({})).toThrow(/mpa-db app-env/);
  });

  it("signs people in on the pipeline Worker's origin in nonprod", () => {
    // one origin, so the session cookie reaches the connect page and billing claim
    const dev = ENVIRONMENTS.dev;
    expect(authPublicUrl(dev)).toBe(pipelinePublicUrl(dev));
    expect(authVars(dev, []).COOKIE_DOMAIN).toBeUndefined();
  });

  it('serves prod on the app host and shares its session with the dashboard', () => {
    const prod = ENVIRONMENTS.prod;
    expect(pipelinePublicUrl(prod)).toBe('https://app.makepdfaccessible.com');
    expect(authPublicUrl(prod)).toBe('https://app.makepdfaccessible.com');
    expect(appDomain(prod)).toEqual({
      name: 'app.makepdfaccessible.com',
      zoneName: 'makepdfaccessible.com',
    });
    expect(appDomain(ENVIRONMENTS.dev)).toBeUndefined();
    expect(cookieDomain(prod)).toBe('makepdfaccessible.com');
    expect(authVars(prod, authTrustedOrigins(prod))).toMatchObject({
      COOKIE_DOMAIN: 'makepdfaccessible.com',
      TRUSTED_ORIGINS:
        'https://app.makepdfaccessible.com,https://dashboard.makepdfaccessible.com',
      DASHBOARD_URL: 'https://dashboard.makepdfaccessible.com',
    });
    expect(authVars(ENVIRONMENTS.dev, []).DASHBOARD_URL).toBeUndefined();
    expect(authTrustedOrigins(ENVIRONMENTS.dev)).toEqual([
      pipelinePublicUrl(ENVIRONMENTS.dev),
    ]);
  });

  it('trusts only our own origins and verifies domains through DNS', () => {
    const vars = authVars(ENVIRONMENTS.dev, ['https://a.example', '']);
    expect(vars.ENVIRONMENT).toBe('dev');
    expect(vars.TRUSTED_ORIGINS).toBe('https://a.example');
    expect(vars.TRUSTED_IDP_ORIGINS).toBe('');
    expect(vars.LOCAL_VERIFIED_DOMAINS).toBe('');
  });
});

describe('auth Worker SAML key', () => {
  it('binds the SP key and certificate from the account Secrets Store', () => {
    expect(samlSpSecrets(ENVIRONMENTS.dev)).toEqual({
      storeId: SECRETS_STORE_IDS.nonprod,
      keySecret: 'pdf-accessibility-dev-saml-sp-key',
      certSecret: 'pdf-accessibility-dev-saml-sp-cert',
    });
    expect(samlSpSecrets(ENVIRONMENTS.prod).storeId).toBe(
      SECRETS_STORE_IDS.prod
    );
    // the names the script creates (scripts/saml-sp-key.sh)
    const script = readFileSync(
      fileURLToPath(new URL('../scripts/saml-sp-key.sh', import.meta.url)),
      'utf8'
    );
    expect(script).toContain('key_name="pdf-accessibility-$env-saml-sp-key"');
    expect(script).toContain('cert_name="pdf-accessibility-$env-saml-sp-cert"');
    expect(script).toContain(SECRETS_STORE_IDS.nonprod);
    expect(script).toContain(SECRETS_STORE_IDS.prod);
  });
});
