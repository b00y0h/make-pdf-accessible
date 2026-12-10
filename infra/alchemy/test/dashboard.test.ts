import { describe, expect, it } from 'vitest';
import { ENVIRONMENTS } from '../src/config.ts';
import {
  dashboardBuildDir,
  dashboardVars,
  hasDashboard,
} from '../src/platform/dashboard.ts';

describe('dashboard Worker', () => {
  it('runs outside production only', () => {
    expect(hasDashboard(ENVIRONMENTS.dev)).toBe(true);
    expect(hasDashboard(ENVIRONMENTS.staging)).toBe(true);
    expect(hasDashboard(ENVIRONMENTS.prod)).toBe(false);
  });

  it('points every URL at the pipeline origin it is served from', () => {
    const url =
      'https://pdf-accessibility-staging-pipeline.example.workers.dev';
    const vars = dashboardVars(url, { PLATFORM_ADMIN_EMAILS: ' a@x.edu ' });
    expect(vars.AUTH_URL).toBe(url);
    expect(vars.PIPELINE_URL).toBe(url);
    expect(vars.NEXT_PUBLIC_APP_URL).toBe(url);
    expect(vars.NEXT_PUBLIC_SIGN_IN_URL).toBe(url);
    expect(vars.DASHBOARD_ADMIN_EMAILS).toBe('a@x.edu');
    expect(dashboardVars(url, {}).DASHBOARD_ADMIN_EMAILS).toBe('');
  });

  it('reads the build from dashboard/.open-next unless told otherwise', () => {
    expect(dashboardBuildDir({})).toMatch(/dashboard\/\.open-next$/);
    expect(dashboardBuildDir({ MPA_DASHBOARD_DIR: '/tmp/d' })).toBe('/tmp/d');
  });
});
