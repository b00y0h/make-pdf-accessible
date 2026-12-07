import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_SCOPES,
  VERIFY_DELAYS,
  checkConfig,
  isConnectorPath,
  redirectProblem,
  sameUrl,
} from '../src/connectors.ts';

describe('connector config', () => {
  it('keeps the publish policy, redirect and profile', () => {
    expect(
      checkConfig({
        publish: 'draft_html',
        redirect: true,
        profile: 'html_first',
      })
    ).toEqual({ publish: 'draft_html', redirect: true, profile: 'html_first' });
    expect(checkConfig(undefined)).toEqual({});
  });

  it('refuses anything else', () => {
    expect(() => checkConfig({ publish: 'email' })).toThrow();
    expect(() => checkConfig({ redirect: 'yes' })).toThrow();
    expect(() => checkConfig({ profile: 'pdf_ua9' })).toThrow();
    expect(() => checkConfig({ password: 'x' })).toThrow();
    expect(() => checkConfig([])).toThrow();
  });

  it('gives connector keys no management scopes', () => {
    expect(CONNECTOR_SCOPES).toContain('connector');
    expect(CONNECTOR_SCOPES).toContain('jobs:write');
    expect(CONNECTOR_SCOPES.some((s) => s.endsWith(':manage'))).toBe(false);
    expect(CONNECTOR_SCOPES).not.toContain('admin');
  });
});

describe('verification', () => {
  const page = 'https://www.example.edu/syllabus/';
  const old = 'https://www.example.edu/files/syllabus.pdf';

  it('accepts a permanent redirect to the page', () => {
    expect(redirectProblem(301, page, old, page)).toBeNull();
    expect(redirectProblem(308, '/syllabus', old, page)).toBeNull();
  });

  it('says what is wrong with any other answer', () => {
    expect(redirectProblem(302, page, old, page)).toMatch(/permanent/);
    expect(redirectProblem(200, null, old, page)).toMatch(/200/);
    expect(redirectProblem(301, null, old, page)).toMatch(/Location/);
    expect(
      redirectProblem(301, 'https://www.example.edu/other/', old, page)
    ).toMatch(/other/);
  });

  it('compares addresses without fragments or trailing slashes', () => {
    expect(sameUrl('https://a.edu/x/#top', 'https://a.edu/x')).toBe(true);
    expect(sameUrl('https://a.edu/x', 'https://a.edu/y')).toBe(false);
  });

  it('checks within the first minute and gives up after a few', () => {
    expect(VERIFY_DELAYS[0]).toBeLessThanOrEqual(10);
    expect(VERIFY_DELAYS.reduce((a, b) => a + b, 0)).toBeLessThan(15 * 60);
  });

  it('routes connectors and publications', () => {
    expect(isConnectorPath('/v1/connectors')).toBe(true);
    expect(isConnectorPath('/v1/publications/x/verify')).toBe(true);
    expect(isConnectorPath('/v1/connectorsx')).toBe(false);
  });
});
