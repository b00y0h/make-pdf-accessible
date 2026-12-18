/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { isAllowedPipelinePath } from '@/lib/pipeline-proxy';

const SITE = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';

describe('pipeline proxy', () => {
  it('passes the inventory and crawl routes', () => {
    expect(isAllowedPipelinePath('GET', 'v1/sites')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/sites')).toBe(true);
    expect(isAllowedPipelinePath('GET', `v1/sites/${SITE}/inventory`)).toBe(
      true
    );
    expect(isAllowedPipelinePath('GET', `v1/sites/${SITE}/plan.csv`)).toBe(
      true
    );
    expect(isAllowedPipelinePath('POST', `v1/sites/${SITE}/crawls`)).toBe(true);
    expect(isAllowedPipelinePath('POST', `v1/sites/${SITE}/imports`)).toBe(
      true
    );
    expect(
      isAllowedPipelinePath('POST', `v1/inventory/items/${SITE}/decisions`)
    ).toBe(true);
  });

  it('passes the webhook and connector routes', () => {
    expect(isAllowedPipelinePath('GET', 'v1/webhooks/endpoints')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/webhooks/endpoints')).toBe(true);
    expect(
      isAllowedPipelinePath('PATCH', `v1/webhooks/endpoints/${SITE}`)
    ).toBe(true);
    expect(
      isAllowedPipelinePath('DELETE', `v1/webhooks/endpoints/${SITE}`)
    ).toBe(true);
    expect(
      isAllowedPipelinePath('POST', `v1/webhooks/endpoints/${SITE}/rotate`)
    ).toBe(true);
    expect(
      isAllowedPipelinePath('POST', `v1/webhooks/endpoints/${SITE}/test`)
    ).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/webhooks/deliveries')).toBe(true);
    expect(
      isAllowedPipelinePath('POST', `v1/webhooks/deliveries/${SITE}/replay`)
    ).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/connectors')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/connectors')).toBe(true);
    expect(isAllowedPipelinePath('POST', `v1/connectors/${SITE}/revoke`)).toBe(
      true
    );
    expect(isAllowedPipelinePath('GET', 'v1/connectors/me')).toBe(false);
    expect(isAllowedPipelinePath('POST', 'v1/publications')).toBe(false);
    expect(isAllowedPipelinePath('DELETE', `v1/connectors/${SITE}`)).toBe(
      false
    );
  });

  it('passes the jobs routes the document screens use', () => {
    expect(isAllowedPipelinePath('GET', 'v1/jobs')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/jobs')).toBe(true);
    expect(isAllowedPipelinePath('GET', `v1/jobs/${SITE}`)).toBe(true);
    for (const file of ['output', 'original', 'validation', 'pages']) {
      expect(isAllowedPipelinePath('GET', `v1/jobs/${SITE}/${file}`)).toBe(
        true
      );
    }
    expect(isAllowedPipelinePath('POST', `v1/jobs/${SITE}/run-now`)).toBe(true);
    expect(isAllowedPipelinePath('GET', `v1/jobs/${SITE}/inspect`)).toBe(false);
    expect(isAllowedPipelinePath('GET', `v1/jobs/${SITE}/pages/1/source`)).toBe(
      false
    );
    expect(isAllowedPipelinePath('DELETE', `v1/jobs/${SITE}`)).toBe(false);
    expect(isAllowedPipelinePath('GET', 'v1/jobs/not-a-uuid')).toBe(false);
  });

  it('reaches API keys, billing and the tenant admin API', () => {
    expect(isAllowedPipelinePath('GET', 'v1/api-keys')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/api-keys')).toBe(true);
    expect(isAllowedPipelinePath('POST', `v1/api-keys/${SITE}/revoke`)).toBe(
      true
    );
    expect(isAllowedPipelinePath('DELETE', `v1/api-keys/${SITE}`)).toBe(false);
    expect(isAllowedPipelinePath('GET', 'v1/billing')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/billing/portal')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/billing/upgrade')).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/billing/upgrade')).toBe(false);
    expect(isAllowedPipelinePath('POST', 'v1/billing/start')).toBe(false);
    expect(isAllowedPipelinePath('POST', 'v1/billing/webhook')).toBe(false);
    const t = `v1/tenants/${SITE}`;
    expect(isAllowedPipelinePath('GET', t)).toBe(true);
    expect(isAllowedPipelinePath('PATCH', t)).toBe(true);
    expect(isAllowedPipelinePath('GET', `${t}/members`)).toBe(true);
    expect(isAllowedPipelinePath('PUT', `${t}/members`)).toBe(true);
    expect(isAllowedPipelinePath('DELETE', `${t}/members/${SITE}`)).toBe(true);
    expect(isAllowedPipelinePath('POST', `${t}/domains`)).toBe(true);
    expect(
      isAllowedPipelinePath('POST', `${t}/domains/campus.example.edu/verify`)
    ).toBe(true);
    expect(isAllowedPipelinePath('PATCH', `${t}/domains/example.edu`)).toBe(
      true
    );
    expect(isAllowedPipelinePath('DELETE', `${t}/domains/example.edu`)).toBe(
      true
    );
    expect(isAllowedPipelinePath('POST', `${t}/sso`)).toBe(true);
    expect(isAllowedPipelinePath('GET', `${t}/sso/state-u/sp`)).toBe(true);
    expect(isAllowedPipelinePath('PATCH', `${t}/sso/state-u`)).toBe(true);
    expect(isAllowedPipelinePath('DELETE', `${t}/sso/state-u`)).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/tenants')).toBe(false);
    expect(isAllowedPipelinePath('POST', 'v1/tenants')).toBe(false);
    expect(isAllowedPipelinePath('PUT', `${t}/domains`)).toBe(false);
    expect(isAllowedPipelinePath('GET', `${t}/domains/../members`)).toBe(false);
    expect(isAllowedPipelinePath('DELETE', `${t}/domains/localhost`)).toBe(
      false
    );
  });

  it('reaches review, reports, audit and evidence', () => {
    expect(isAllowedPipelinePath('GET', 'v1/review')).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/review/summary')).toBe(true);
    expect(isAllowedPipelinePath('POST', `v1/review/${SITE}`)).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/review/summary')).toBe(false);
    expect(isAllowedPipelinePath('GET', 'v1/reports/conformance')).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/usage')).toBe(true);
    expect(isAllowedPipelinePath('GET', 'v1/admin/overview')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/usage')).toBe(false);
    expect(isAllowedPipelinePath('GET', 'v1/reports/conformance.csv')).toBe(
      true
    );
    expect(isAllowedPipelinePath('GET', 'v1/audit')).toBe(true);
    expect(isAllowedPipelinePath('GET', `v1/jobs/${SITE}/evidence`)).toBe(true);
    expect(
      isAllowedPipelinePath('GET', `v1/jobs/${SITE}/pages/3/described`)
    ).toBe(true);
    expect(isAllowedPipelinePath('GET', `v1/jobs/${SITE}/pages/0/tagged`)).toBe(
      false
    );
  });

  it('reaches the platform user admin, read and sign-out only', () => {
    expect(isAllowedPipelinePath('GET', 'v1/admin/users')).toBe(true);
    expect(isAllowedPipelinePath('GET', `v1/admin/users/${SITE}`)).toBe(true);
    expect(
      isAllowedPipelinePath('POST', `v1/admin/users/${SITE}/sign-out`)
    ).toBe(true);
    expect(isAllowedPipelinePath('DELETE', `v1/admin/users/${SITE}`)).toBe(
      false
    );
    expect(isAllowedPipelinePath('POST', 'v1/admin/users')).toBe(false);
  });

  it('reaches the prospect crawls, list and start only', () => {
    expect(isAllowedPipelinePath('GET', 'v1/prospects')).toBe(true);
    expect(isAllowedPipelinePath('POST', 'v1/prospects')).toBe(true);
    expect(isAllowedPipelinePath('DELETE', 'v1/prospects')).toBe(false);
    expect(isAllowedPipelinePath('GET', `v1/prospects/${SITE}`)).toBe(false);
  });

  it('refuses everything else', () => {
    expect(isAllowedPipelinePath('GET', 'v1/audit/exports')).toBe(false);
    expect(isAllowedPipelinePath('DELETE', `v1/sites/${SITE}`)).toBe(false);
    expect(isAllowedPipelinePath('PATCH', `v1/sites/${SITE}`)).toBe(true);
    expect(isAllowedPipelinePath('PATCH', `v1/sites/${SITE}/crawls`)).toBe(
      false
    );
    expect(isAllowedPipelinePath('PATCH', 'v1/sites')).toBe(false);
    expect(isAllowedPipelinePath('GET', 'v1/sites/../jobs')).toBe(false);
    expect(isAllowedPipelinePath('GET', `v1/sites/not-a-uuid/inventory`)).toBe(
      false
    );
    expect(isAllowedPipelinePath('POST', `v1/sites/${SITE}/triage`)).toBe(
      false
    );
  });
});
