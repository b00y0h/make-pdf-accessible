import { describe, expect, it } from 'vitest';
import { keyScope, wrappingKeyId } from '../src/objectkeys.ts';

const T = '11111111-2222-4333-8444-555555555555';
const SHA = 'a'.repeat(64);
const RECIPE = 'b'.repeat(64);
const JOB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('object key scopes', () => {
  it('gives an original its own key', () => {
    expect(keyScope(`${T}/originals/${SHA}.pdf`)).toEqual({
      tenantId: T,
      prefix: `${T}/originals/${SHA}.pdf`,
    });
  });

  it('shares one key across a document and recipe, partial outputs included', () => {
    const prefix = `${T}/artifacts/${SHA}/${RECIPE}/`;
    for (const path of [
      'output.pdf',
      'validator/verapdf.json',
      `partial/${JOB}/output.html`,
    ]) {
      expect(keyScope(prefix + path)).toEqual({ tenantId: T, prefix });
    }
  });

  it('shares one key across a job’s working pages', () => {
    const prefix = `${T}/pages/${JOB}/`;
    for (const path of [
      '00001.pdf',
      'tagged/00001.pdf',
      'compare/inhouse/output.pdf',
    ]) {
      expect(keyScope(prefix + path)).toEqual({ tenantId: T, prefix });
    }
  });

  it.each([
    `${T}/incoming/upload.pdf`,
    `${T}/evidence/${SHA}/${RECIPE}/${JOB}/manifest.json`,
    `not-a-tenant/originals/${SHA}.pdf`,
    `${T}/artifacts/${SHA}/`,
    `${T}/pages/${JOB}`,
  ])('leaves %s without a key', (key) => {
    expect(keyScope(key)).toBeNull();
  });
});

describe('wrapping keys', () => {
  const prefix = 'alias/pdf-accessibility-dev-data-';
  it('uses the tier key by plan', () => {
    expect(wrappingKeyId(prefix, 'free', null)).toBe(`${prefix}team`);
    expect(wrappingKeyId(prefix, 'team', null)).toBe(`${prefix}team`);
    expect(wrappingKeyId(prefix, 'campus', null)).toBe(`${prefix}campus`);
    expect(wrappingKeyId(prefix, 'system', null)).toBe(`${prefix}campus`);
  });

  it('uses a tenant’s own key when it has one', () => {
    const arn = 'arn:aws:kms:us-east-1:1:key/k';
    expect(wrappingKeyId(prefix, 'system', arn)).toBe(arn);
  });
});
