import { describe, expect, it } from 'vitest';
import { isReviewPath, pageOf, resolve } from '../src/review.ts';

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
