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
