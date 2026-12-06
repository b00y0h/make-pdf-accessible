import { describe, expect, it } from 'vitest';
import { mapPool } from '../src/remediate.ts';

describe('mapPool', () => {
  it.each([1, 3, 10, 50])(
    'never has more than %i in flight and keeps order',
    async (limit) => {
      let inFlight = 0;
      let peak = 0;
      const items = Array.from({ length: 40 }, (_, i) => i + 1);
      const out = await mapPool(items, limit, async (n) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, (n * 7) % 5));
        inFlight--;
        return n * 2;
      });
      expect(peak).toBeLessThanOrEqual(limit);
      expect(peak).toBe(Math.min(limit, items.length));
      expect(out).toEqual(items.map((n) => n * 2));
    }
  );

  it('handles an empty list', async () => {
    expect(await mapPool([], 5, async (n: number) => n)).toEqual([]);
  });
});
