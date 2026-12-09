import { describe, expect, it } from 'vitest';
import { auditLine, monthBounds, openMonthStart } from '../src/auditexport.ts';

describe('audit export months', () => {
  it('bounds a month in UTC, across a year end', () => {
    expect(monthBounds('2026-12')).toEqual({
      start: new Date('2026-12-01T00:00:00Z'),
      end: new Date('2027-01-01T00:00:00Z'),
    });
    expect(() => monthBounds('2026-13')).toThrow();
    expect(() => monthBounds('26-01')).toThrow();
  });

  it('closes a month one day after it ends', () => {
    // On 1 December, November is still open: a late transaction may be writing into it.
    expect(openMonthStart(new Date('2026-12-01T23:00:00Z'))).toEqual(
      new Date('2026-11-01T00:00:00Z')
    );
    expect(openMonthStart(new Date('2026-12-02T00:00:01Z'))).toEqual(
      new Date('2026-12-01T00:00:00Z')
    );
    expect(openMonthStart(new Date('2027-01-01T12:00:00Z'))).toEqual(
      new Date('2026-12-01T00:00:00Z')
    );
  });

  it('writes a row as one JSON line with a fixed key order', () => {
    const row = {
      after: { role: 'admin' },
      before: null,
      target_id: 'm1',
      target_table: 'memberships',
      action: 'memberships.update',
      actor: 'user:u1',
      occurred_at: '2026-11-03T10:00:00.123456Z',
      id: 'a1',
    };
    const line = auditLine(row);
    expect(line.endsWith('\n')).toBe(true);
    expect(Object.keys(JSON.parse(line))).toEqual([
      'id',
      'occurred_at',
      'actor',
      'action',
      'target_table',
      'target_id',
      'before',
      'after',
    ]);
    expect(auditLine(row)).toBe(line);
  });
});
