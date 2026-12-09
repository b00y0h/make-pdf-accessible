import { describe, expect, it } from 'vitest';
import { isAuditPath, parseAuditQuery } from '../src/audit.ts';

const q = (s: string) => parseAuditQuery(new URLSearchParams(s));

describe('audit log route', () => {
  it('matches only its path', () => {
    expect(isAuditPath('/v1/audit')).toBe(true);
    expect(isAuditPath('/v1/audit/x')).toBe(false);
    expect(isAuditPath('/v1/audit/exports')).toBe(true);
    expect(isAuditPath('/v1/audit/exports/2026-11')).toBe(true);
    expect(isAuditPath('/v1/audit/exports/2026-13')).toBe(false);
    expect(isAuditPath('/v1/audit/exports/2026-11/x')).toBe(false);
  });

  it('defaults to the newest 100', () => {
    expect(q('')).toEqual({ limit: 100, before: null, action: null });
  });

  it('takes a page size, a cursor and an action prefix', () => {
    expect(
      q('limit=20&before=2026-12-01T00:00:00Z&action=api_keys.update')
    ).toEqual({
      limit: 20,
      before: '2026-12-01T00:00:00Z',
      action: 'api_keys.update',
    });
    expect(q('action=deletions.').action).toBe('deletions.');
  });

  it.each([
    'limit=0',
    'limit=501',
    'limit=x',
    'before=yesterday',
    "action=x'or",
    'action=%',
  ])('refuses %s', (s) => {
    expect(() => q(s)).toThrow();
  });
});
