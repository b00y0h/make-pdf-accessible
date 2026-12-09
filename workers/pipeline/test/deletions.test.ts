import { describe, expect, it } from 'vitest';
import { deletePrefix, isDeletionPath, present } from '../src/deletions.ts';
import type { DeletionRow } from '../src/deletions.ts';

/** An R2 bucket in memory that lists `pageSize` keys at a time, as R2 pages its listings. */
function bucket(keys: string[], pageSize = 2) {
  const stored = new Set(keys);
  const deleted: string[][] = [];
  return {
    stored,
    deleted,
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      const all = [...stored].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const objects = all
        .slice(start, start + pageSize)
        .map((key) => ({ key }));
      const next = start + pageSize;
      return next < all.length
        ? { objects, truncated: true, cursor: String(next) }
        : { objects, truncated: false };
    },
    async delete(batch: string[]) {
      deleted.push(batch);
    },
  };
}

describe('deletePrefix', () => {
  it('removes every object under the prefix, page by page, and nothing else', async () => {
    const t = '00000000-0000-4000-8000-000000000001';
    const b = bucket([
      `${t}/artifacts/aa/r1/output.pdf`,
      `${t}/artifacts/aa/r1/partial/j/output.pdf`,
      `${t}/artifacts/aa/r2/output.html`,
      `${t}/artifacts/ab/r1/output.pdf`,
    ]);
    const removed = await deletePrefix(
      b as unknown as R2Bucket,
      `${t}/artifacts/aa/`
    );
    expect(removed).toBe(3);
    expect(b.deleted.flat().sort()).toEqual([
      `${t}/artifacts/aa/r1/output.pdf`,
      `${t}/artifacts/aa/r1/partial/j/output.pdf`,
      `${t}/artifacts/aa/r2/output.html`,
    ]);
  });

  it('is a no-op when nothing is left, so a repeated deletion is safe', async () => {
    const b = bucket([]);
    expect(await deletePrefix(b as unknown as R2Bucket, 'x/')).toBe(0);
    expect(b.deleted).toEqual([]);
  });
});

describe('routes and presentation', () => {
  it('matches only a single document or deletion id', () => {
    expect(isDeletionPath('/v1/documents/abc')).toBe(true);
    expect(isDeletionPath('/v1/deletions/abc')).toBe(true);
    expect(isDeletionPath('/v1/documents')).toBe(false);
    expect(isDeletionPath('/v1/documents/abc/jobs')).toBe(false);
  });

  it('shows the last error only while a deletion is still open', () => {
    const row = {
      id: 'd',
      tenant_id: 't',
      kind: 'document',
      target_id: 'doc',
      plan: { sha256: 'a', title: null, jobs: [], evidence: [] },
      status: 'pending',
      attempts: 1,
      last_error: 'R2 unavailable',
      requested_at: '2026-12-09T00:00:00Z',
      finished_at: null,
      certificate: null,
    } satisfies DeletionRow;
    expect(present(row)).toMatchObject({
      status: 'pending',
      last_error: 'R2 unavailable',
    });
    expect(present({ ...row, status: 'done' })).not.toHaveProperty(
      'last_error'
    );
    expect(present(row)).not.toHaveProperty('plan');
  });
});
