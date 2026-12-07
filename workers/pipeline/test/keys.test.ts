import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  artifactPrefix,
  evidencePrefix,
  incomingKey,
  originalKey,
  pageKey,
  taggedPageKey,
  ocrPageKey,
  describedPageKey,
} from '../src/keys.ts';

const vectors = JSON.parse(
  readFileSync(
    resolve(
      import.meta.dirname,
      '../../../services/pipeline/tests/fixtures/key-vectors.json'
    ),
    'utf8'
  )
) as {
  tenant_id: string;
  job_id: string;
  sha256: string;
  recipe: string;
  upload_id: string;
  page_number: number;
  expected: Record<string, string>;
};

describe('key-builder', () => {
  it('matches the Python builder on the shared vectors', () => {
    const {
      tenant_id: t,
      job_id: j,
      sha256: s,
      recipe: r,
      page_number: n,
    } = vectors;
    expect({
      incoming_key: incomingKey(t, vectors.upload_id),
      original_key: originalKey(t, s),
      artifact_prefix: artifactPrefix(t, s, r),
      evidence_prefix: evidencePrefix(t, s, r, j),
      page_key: pageKey(t, j, n),
      tagged_page_key: taggedPageKey(t, j, n),
      ocr_page_key: ocrPageKey(t, j, n),
      described_page_key: describedPageKey(t, j, n),
    }).toEqual(vectors.expected);
  });

  it('lowercases ids', () => {
    expect(originalKey(vectors.tenant_id.toUpperCase(), vectors.sha256)).toBe(
      vectors.expected.original_key
    );
  });

  it.each([
    () => originalKey('not-a-uuid', vectors.sha256),
    () => originalKey(vectors.tenant_id, 'A'.repeat(64)),
    () => artifactPrefix(vectors.tenant_id, vectors.sha256, 'short'),
    () => incomingKey(vectors.tenant_id, '../escape'),
    () => incomingKey(vectors.tenant_id, 'a/b'),
    () => pageKey(vectors.tenant_id, vectors.job_id, 0),
    () => pageKey(vectors.tenant_id, vectors.job_id, 1.5),
  ])('rejects unsafe input %#', (build) => {
    expect(build).toThrow();
  });
});
