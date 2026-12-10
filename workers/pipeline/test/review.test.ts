import { describe, expect, it } from 'vitest';
import type { Tx } from '../src/db.ts';
import { isReviewPath, pageOf, resolve, reviewParams } from '../src/review.ts';

describe('review answers', () => {
  it('records an approval or a rejection with an optional note', () => {
    expect(resolve('alt_text', { action: 'approve' })).toEqual({
      status: 'approved',
      resolution: { action: 'approve' },
    });
    expect(
      resolve('ocr_page', { action: 'reject', note: '  page is blank  ' })
    ).toEqual({
      status: 'rejected',
      resolution: { action: 'reject', note: 'page is blank' },
    });
  });

  it('keeps edited alt text, or marks the image decorative', () => {
    expect(
      resolve('alt_text', { action: 'edit', alt: ' Bar chart of enrolment ' })
    ).toEqual({
      status: 'edited',
      resolution: {
        action: 'edit',
        alt: 'Bar chart of enrolment',
        decorative: false,
      },
    });
    expect(
      resolve('alt_text', { action: 'edit', decorative: true, alt: 'x' })
        .resolution
    ).toEqual({ action: 'edit', alt: '', decorative: true });
  });

  it('refuses what it cannot record', () => {
    expect(() => resolve('alt_text', { action: 'publish' })).toThrow(
      /approve, edit, reject/
    );
    expect(() => resolve('alt_text', { action: 'edit', alt: ' ' })).toThrow(
      /decorative/
    );
    expect(() =>
      resolve('alt_text', { action: 'edit', alt: 'x'.repeat(2001) })
    ).toThrow(/2000/);
    expect(() => resolve('ocr_page', { action: 'edit', alt: 'x' })).toThrow(
      /only alt text/
    );
    expect(() => resolve('alt_text', { action: 'reject' })).toThrow(
      /approved or edited/
    );
  });
});

describe('review runs', () => {
  const JOB = '11111111-1111-4111-8111-111111111111';
  const TENANT = '22222222-2222-4222-8222-222222222222';
  const txWith = (row: Record<string, unknown> | undefined) =>
    ({ query: async () => (row ? [row] : []) }) as unknown as Tx;
  const row = {
    document_id: '33333333-3333-4333-8333-333333333333',
    source_sha256: 'a'.repeat(64),
    recipe: 'b'.repeat(64),
    profile: 'pdf_ua1_standard',
    status: 'completed',
    title: 'Catalog',
    plan: 'campus',
    revision: 1,
  };

  it('asks for the next evidence revision of a finished job', async () => {
    expect(await reviewParams(txWith(row), TENANT, JOB)).toEqual({
      jobId: JOB,
      tenantId: TENANT,
      documentId: row.document_id,
      sha256: row.source_sha256,
      recipe: row.recipe,
      profile: 'pdf_ua1_standard',
      tier: 'campus',
      title: 'Catalog',
      lang: null,
      review: { revision: 2 },
    });
    expect(
      (await reviewParams(txWith({ ...row, revision: null }), TENANT, JOB))
        ?.review
    ).toEqual({ revision: 2 });
    expect(
      (await reviewParams(txWith({ ...row, revision: 3 }), TENANT, JOB))?.review
    ).toEqual({ revision: 4 });
  });

  it('waits for a job that is still running', async () => {
    expect(
      await reviewParams(txWith({ ...row, status: 'merging' }), TENANT, JOB)
    ).toBeNull();
    expect(await reviewParams(txWith(undefined), TENANT, JOB)).toBeNull();
  });
});

describe('review helpers', () => {
  it('finds the page of an element', () => {
    expect(pageOf('page:3')).toBe(3);
    expect(pageOf('page:12/figure:2')).toBe(12);
    expect(pageOf('doc:lang')).toBeNull();
  });

  it('routes only its own paths', () => {
    expect(isReviewPath('/v1/review')).toBe(true);
    expect(isReviewPath('/v1/review/summary')).toBe(true);
    expect(isReviewPath('/v1/reviews')).toBe(false);
  });
});
