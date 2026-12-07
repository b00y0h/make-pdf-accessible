import { describe, expect, it } from 'vitest';
import { ENVIRONMENTS } from '../src/config.ts';
import {
  authDatabaseUrlFromEnv,
  authPublicUrl,
  authVars,
} from '../src/platform/auth.ts';
import { pipelinePublicUrl } from '../src/platform/pipeline.ts';

describe('auth Worker', () => {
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

  it('lives beside the pipeline Worker on workers.dev in nonprod', () => {
    const dev = ENVIRONMENTS.dev;
    expect(authPublicUrl(dev)).toBe(
      pipelinePublicUrl(dev).replace('-pipeline.', '-auth.')
    );
    expect(authPublicUrl(ENVIRONMENTS.prod)).toBe('');
  });

  it('trusts only our own origins and verifies domains through DNS', () => {
    const vars = authVars(ENVIRONMENTS.dev, ['https://a.example', '']);
    expect(vars.ENVIRONMENT).toBe('dev');
    expect(vars.TRUSTED_ORIGINS).toBe('https://a.example');
    expect(vars.TRUSTED_IDP_ORIGINS).toBe('');
    expect(vars.LOCAL_VERIFIED_DOMAINS).toBe('');
  });
});
